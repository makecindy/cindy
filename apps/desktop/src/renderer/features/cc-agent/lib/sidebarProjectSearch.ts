import type { PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import {
  filterFolderPickerOptions,
  type FolderPickerOption,
} from '@/components/new-chat/FolderPickerPopover';
import type { ProjectKeyComparisonScope } from '../../../../shared/projectKeys';
import type {
  FilterCreators,
  FilterGroupBy,
  FilterLastActivity,
  FilterProjects,
  FilterVendor,
} from '../hooks/helpers/sidebarFilterCore';
import { projectKeyComparisonKey, type ProjectNode } from './projectGrouping';
import { getRemoteProjectMachineIdentity } from './remoteProjectIdentity';
import { buildProjectKeyComparisonSet, projectKeyComparisonSetHas } from './sidebarProjectVisibility';

export interface SidebarProjectSearchEntry extends FolderPickerOption {
  project: ProjectNode;
  remoteLabel: string | null;
  hidden: boolean;
  subtitle: string;
}

function matchRank(entry: SidebarProjectSearchEntry, needle: string): number {
  const name = entry.name.toLowerCase();
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  return 3;
}

export function buildSidebarProjectSearchEntries(
  projects: readonly ProjectNode[],
  hiddenProjectKeys: ReadonlySet<string>,
  projectKeyScope: ProjectKeyComparisonScope,
): SidebarProjectSearchEntry[] {
  const hiddenComparisonKeys = buildProjectKeyComparisonSet(hiddenProjectKeys, projectKeyScope);
  const seen = new Set<string>();
  const entries: SidebarProjectSearchEntry[] = [];
  for (const project of projects) {
    if (isTeammateProjectPath(project.workingDir)) continue;
    const comparisonKey = projectKeyComparisonKey(project.projectKey, projectKeyScope) ?? project.projectKey;
    if (seen.has(comparisonKey)) continue;
    seen.add(comparisonKey);
    const remoteLabel =
      getRemoteProjectMachineIdentity(project)?.displayLabel ??
      project.deviceLinkDeviceName ??
      project.remoteHostId ??
      null;
    const posixPath = project.workingDir.replace(/\\/g, '/');
    const subtitle = remoteLabel ? `${remoteLabel} · ${posixPath}` : posixPath;
    entries.push({
      path: project.workingDir,
      name: project.displayName,
      description: subtitle,
      project,
      remoteLabel,
      hidden: projectKeyComparisonSetHas(hiddenComparisonKeys, project.projectKey, projectKeyScope),
      subtitle,
    });
  }
  return entries;
}

export function filterSidebarProjectSearchEntries(
  entries: readonly SidebarProjectSearchEntry[],
  query: string,
): SidebarProjectSearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const filtered = filterFolderPickerOptions(entries, query) as readonly SidebarProjectSearchEntry[];
  return filtered.slice().sort((a, b) => {
    const rankDiff = matchRank(a, needle) - matchRank(b, needle);
    if (rankDiff !== 0) return rankDiff;
    return a.hidden === b.hidden ? 0 : a.hidden ? 1 : -1;
  });
}

export interface LocateProjectFilterControls {
  groupBy: FilterGroupBy;
  projects: FilterProjects;
  lastActivity: FilterLastActivity;
  creators: FilterCreators;
  vendor: FilterVendor;
  pluginSources?: PluginSessionFilter;
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated: boolean;
  setGroupBy: (groupBy: FilterGroupBy) => void;
  ensureProjectIncluded: (projectKey: string) => void;
  setLastActivity: (lastActivity: FilterLastActivity) => void;
  setCreatorsAll: () => void;
  setVendor: (vendor: FilterVendor) => void;
  setPluginSources?: (sources: PluginSessionFilter) => void;
  setHideAutomations: (hide: boolean) => void;
  setHideIm?: (hide: boolean) => void;
  setHideTaskCreated: (hide: boolean) => void;
}

export function prepareSidebarFiltersForProjectLocate({
  projectKey,
  filter,
  isPinned,
  inFilteredGroups,
  matchesVendor,
}: {
  projectKey: string;
  filter: LocateProjectFilterControls;
  isPinned: boolean;
  inFilteredGroups: boolean;
  matchesVendor: boolean;
}): void {
  if (filter.groupBy !== 'project') filter.setGroupBy('project');
  if (filter.projects !== 'all') filter.ensureProjectIncluded(projectKey);
  if (isPinned) return;
  if (inFilteredGroups && matchesVendor) return;
  if (inFilteredGroups) {
    if (filter.vendor !== 'all') filter.setVendor('all');
    return;
  }
  if (filter.lastActivity !== 'all') filter.setLastActivity('all');
  if (filter.creators !== 'all') filter.setCreatorsAll();
  if (filter.vendor !== 'all') filter.setVendor('all');
  if (filter.pluginSources !== undefined && filter.pluginSources !== 'all') {
    filter.setPluginSources?.('all');
  }
  if (filter.hideAutomations) filter.setHideAutomations(false);
  if (filter.hideIm) filter.setHideIm?.(false);
  if (filter.hideTaskCreated) filter.setHideTaskCreated(false);
}

export function mergeFocusableSidebarProjects(
  filteredProjects: readonly Pick<ProjectNode, 'projectKey'>[],
  pinnedProjects: readonly Pick<ProjectNode, 'projectKey'>[],
  projectKeyScope: ProjectKeyComparisonScope,
): Pick<ProjectNode, 'projectKey'>[] {
  if (pinnedProjects.length === 0) return Array.from(filteredProjects);
  const seen = new Set<string>();
  const merged: Pick<ProjectNode, 'projectKey'>[] = [];
  for (const project of [...filteredProjects, ...pinnedProjects]) {
    const key = projectKeyComparisonKey(project.projectKey, projectKeyScope) ?? project.projectKey;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(project);
  }
  return merged;
}
