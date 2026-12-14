import { describe, expect, it, vi } from 'vitest';

import type { ProjectNode } from '../projectGrouping';
import {
  buildSidebarProjectSearchEntries,
  filterSidebarProjectSearchEntries,
  mergeFocusableSidebarProjects,
  prepareSidebarFiltersForProjectLocate,
  type LocateProjectFilterControls,
} from '../sidebarProjectSearch';

function makeProject(index: number, overrides: Partial<ProjectNode> = {}): ProjectNode {
  const workingDir = overrides.workingDir ?? `/Users/dev/workspace/project-${String(index).padStart(3, '0')}`;
  const projectKey =
    overrides.projectKey ??
    (overrides.deviceLinkDeviceId
      ? `device:${overrides.deviceLinkDeviceId}:${workingDir}`
      : overrides.remoteHostId
        ? `remote:${overrides.remoteHostId}:${workingDir}`
        : `local:${workingDir}`);
  return {
    projectKey,
    scope: overrides.scope ?? 'local',
    workingDir,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: `project-${String(index).padStart(3, '0')}`,
    segments: 1,
    sessions: [],
    latestActivityAt: `2026-12-01T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
    ...overrides,
  };
}

describe('sidebarProjectSearch', () => {
  it('filters 120+ projects by alias, path, and remote machine while flagging hidden projects and excluding teammate dirs', () => {
    const projects: ProjectNode[] = Array.from({ length: 120 }, (_, i) => makeProject(i + 1));
    projects[86] = makeProject(87, { displayName: 'Billing Core', workingDir: '/Users/dev/repos/payments-v2' });
    projects[104] = makeProject(105, { displayName: 'Archived Ledger', workingDir: '/Users/dev/archive/ledger-old' });
    projects.push(
      makeProject(121, {
        scope: 'remote',
        workingDir: '/srv/deploy/api-gateway',
        displayName: 'API Gateway',
        deviceLinkDeviceId: 'dev-studio',
        deviceLinkDeviceName: 'Studio Mac',
        deviceLinkConnectionStatus: 'connected',
      }),
      makeProject(122, {
        scope: 'remote',
        workingDir: '/opt/cindy/worker',
        displayName: 'Prod Worker',
        remoteHostId: 'prod-box',
        remoteMachineIdentity: {
          kind: 'ssh',
          label: 'Production (prod-box)',
          detail: 'ops@10.0.0.12',
          displayLabel: 'Production (prod-box) · ops@10.0.0.12',
        },
      }),
      makeProject(123, { workingDir: 'C:\\Work\\WinPortal', projectKey: 'local:C:\\Work\\WinPortal', displayName: 'WinPortal' }),
      makeProject(124, {
        workingDir: '/Users/dev/.cindy/owners/owner-1/bots/helper-bot/workspace',
        projectKey: 'local:/Users/dev/.cindy/owners/owner-1/bots/helper-bot/workspace',
        displayName: 'Helper Bot',
      }),
    );

    const hiddenKeys = new Set<string>([projects[104].projectKey]);
    const entries = buildSidebarProjectSearchEntries(projects, hiddenKeys, 'darwin');

    expect(entries.some((e) => e.project.displayName === 'Helper Bot')).toBe(false);
    expect(filterSidebarProjectSearchEntries(entries, '')).toEqual([]);
    expect(filterSidebarProjectSearchEntries(entries, '   ')).toEqual([]);
    expect(filterSidebarProjectSearchEntries(entries, '  BILLING core ').map((e) => [e.project.projectKey, e.hidden])).toEqual([
      [projects[86].projectKey, false],
    ]);
    expect(filterSidebarProjectSearchEntries(entries, 'payments-v2').map((e) => e.project.displayName)).toEqual(['Billing Core']);
    expect(filterSidebarProjectSearchEntries(entries, 'work/winportal').map((e) => e.project.displayName)).toEqual(['WinPortal']);
    expect(filterSidebarProjectSearchEntries(entries, 'studio mac').map((e) => e.project.displayName)).toEqual(['API Gateway']);
    expect(filterSidebarProjectSearchEntries(entries, '10.0.0.12').map((e) => e.project.displayName)).toEqual(['Prod Worker']);

    const hiddenHit = filterSidebarProjectSearchEntries(entries, 'archived ledger');
    expect(hiddenHit.map((e) => [e.project.projectKey, e.hidden])).toEqual([[projects[104].projectKey, true]]);
    expect(hiddenKeys.has(projects[104].projectKey)).toBe(true);
  });

  it('ranks exact and prefix name matches above path matches and visible ahead of hidden in the same tier', () => {
    const pathMatch = makeProject(1, { displayName: 'Workspace Root', workingDir: '/Users/dev/alpha/tools' });
    const hiddenPrefix = makeProject(2, { displayName: 'Alpha Legacy', workingDir: '/Users/dev/old/alpha-legacy' });
    const visiblePrefix = makeProject(3, { displayName: 'Alpha Web', workingDir: '/Users/dev/web/alpha-web' });
    const exact = makeProject(4, { displayName: 'Alpha', workingDir: '/Users/dev/core/main' });
    const entries = buildSidebarProjectSearchEntries(
      [pathMatch, hiddenPrefix, visiblePrefix, exact],
      new Set([hiddenPrefix.projectKey]),
      'darwin',
    );
    expect(filterSidebarProjectSearchEntries(entries, 'alpha').map((e) => e.project.displayName)).toEqual([
      'Alpha',
      'Alpha Web',
      'Alpha Legacy',
      'Workspace Root',
    ]);
  });

  it('deduplicates platform-equivalent project keys', () => {
    const entries = buildSidebarProjectSearchEntries(
      [
        makeProject(1, { workingDir: 'C:\\Repo\\Demo', projectKey: 'local:C:\\Repo\\Demo', displayName: 'Demo' }),
        makeProject(2, { workingDir: 'c:/repo/demo', projectKey: 'local:c:/repo/demo', displayName: 'Demo Copy' }),
      ],
      new Set(['local:c:/repo/demo']),
      'win32',
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.hidden).toBe(true);
  });

  it('clears blocking content filters while preserving project selection when locating an excluded project', () => {
    const makeControls = (overrides: Partial<LocateProjectFilterControls> = {}): LocateProjectFilterControls => ({
      groupBy: 'project', projects: ['local:/other'], lastActivity: '1d', creators: ['bot-1'],
      vendor: ['codex'], pluginSources: [{ instanceId: 'p1', name: 'P1' }],
      hideAutomations: true, hideIm: true, hideTaskCreated: true,
      setGroupBy: vi.fn(), ensureProjectIncluded: vi.fn(), setLastActivity: vi.fn(),
      setCreatorsAll: vi.fn(), setVendor: vi.fn(), setPluginSources: vi.fn(),
      setHideAutomations: vi.fn(), setHideIm: vi.fn(), setHideTaskCreated: vi.fn(),
      ...overrides,
    });

    const missing = makeControls({ groupBy: 'flat' });
    prepareSidebarFiltersForProjectLocate({
      projectKey: 'local:/target', filter: missing, isPinned: false,
      inFilteredGroups: false, matchesVendor: false,
    });
    expect(missing.setGroupBy).toHaveBeenCalledWith('project');
    expect(missing.ensureProjectIncluded).toHaveBeenCalledWith('local:/target');
    expect(missing.setLastActivity).toHaveBeenCalledWith('all');
    expect(missing.setCreatorsAll).toHaveBeenCalledTimes(1);
    expect(missing.setVendor).toHaveBeenCalledWith('all');
    expect(missing.setPluginSources).toHaveBeenCalledWith('all');
    expect(missing.setHideAutomations).toHaveBeenCalledWith(false);
    expect(missing.setHideIm).toHaveBeenCalledWith(false);
    expect(missing.setHideTaskCreated).toHaveBeenCalledWith(false);

    const vendorOnly = makeControls();
    prepareSidebarFiltersForProjectLocate({
      projectKey: 'local:/target', filter: vendorOnly, isPinned: false,
      inFilteredGroups: true, matchesVendor: false,
    });
    expect(vendorOnly.ensureProjectIncluded).toHaveBeenCalledWith('local:/target');
    expect(vendorOnly.setVendor).toHaveBeenCalledWith('all');
    expect(vendorOnly.setLastActivity).not.toHaveBeenCalled();
    expect(vendorOnly.setCreatorsAll).not.toHaveBeenCalled();

    const alreadyVisible = makeControls();
    prepareSidebarFiltersForProjectLocate({
      projectKey: 'local:/target', filter: alreadyVisible, isPinned: false,
      inFilteredGroups: true, matchesVendor: true,
    });
    expect(alreadyVisible.ensureProjectIncluded).toHaveBeenCalledWith('local:/target');
    expect(alreadyVisible.setVendor).not.toHaveBeenCalled();
    expect(alreadyVisible.setLastActivity).not.toHaveBeenCalled();

    const pinnedExcluded = makeControls();
    prepareSidebarFiltersForProjectLocate({
      projectKey: 'local:/pinned', filter: pinnedExcluded, isPinned: true,
      inFilteredGroups: false, matchesVendor: false,
    });
    expect(pinnedExcluded.setLastActivity).not.toHaveBeenCalled();
    expect(pinnedExcluded.setCreatorsAll).not.toHaveBeenCalled();
    expect(pinnedExcluded.setVendor).not.toHaveBeenCalled();
    expect(pinnedExcluded.setHideAutomations).not.toHaveBeenCalled();
    expect(pinnedExcluded.setHideIm).not.toHaveBeenCalled();
    expect(pinnedExcluded.setHideTaskCreated).not.toHaveBeenCalled();

    expect(
      mergeFocusableSidebarProjects(
        [{ projectKey: 'local:/filtered' }],
        [{ projectKey: 'local:/filtered' }, { projectKey: 'local:/pinned' }],
        'darwin',
      ).map((p) => p.projectKey),
    ).toEqual(['local:/filtered', 'local:/pinned']);
  });
});
