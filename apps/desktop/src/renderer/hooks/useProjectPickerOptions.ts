import { useMemo } from 'react';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { extractDisplayNames } from '../../shared/projectDisplayName';
import { normalizeProjectAliases, projectIdentityKey, projectKeyComparisonKey } from '@/features/cc-agent/lib/projectGrouping';
import { useProjectAliases } from '@/features/cc-agent/hooks/useProjectAliases';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';

export type ProjectPickerEmptyLabelMode = 'generic' | 'dialogue';

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function useProjectPickerOptions(): FolderPickerOption[] {
  const { entries } = useRecentWorkdirs();
  const { aliases } = useProjectAliases();
  const localPlatform = window.electronAPI.platform;

  return useMemo<FolderPickerOption[]>(() => {
    const projectAliases = normalizeProjectAliases(aliases, localPlatform);
    const posixAll = entries.map((entry) => toPosixPath(entry.path));
    const names = extractDisplayNames(posixAll);
    return entries.map((entry, idx) => {
      const posix = posixAll[idx];
      const projectKey = projectIdentityKey('local', entry.path, null);
      const alias = projectAliases.get(projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey);
      return {
        path: entry.path,
        name: alias ?? names[idx],
        description: posix,
        missing: entry.exists === false,
      };
    });
  }, [entries, aliases, localPlatform]);
}

export function getProjectPickerDisplayName(
  cwd: string | null | undefined,
  projectOptions: readonly FolderPickerOption[] | undefined,
  deviceLinkDeviceId?: string | null,
): string | null {
  if (!cwd) return null;
  const normalizedCwd = toPosixPath(cwd);
  const selectedProject = projectOptions?.find((project) => {
    const pathMatches = project.path === cwd || toPosixPath(project.path) === normalizedCwd;
    if (!pathMatches) return false;
    return deviceLinkDeviceId
      ? project.remoteDevice?.deviceId === deviceLinkDeviceId
      : project.remoteDevice === undefined;
  });
  if (selectedProject) return selectedProject.name;
  const parts = normalizedCwd.split('/').filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

export function getProjectPickerEmptyLabelKey(mode: ProjectPickerEmptyLabelMode): string {
  return mode === 'generic'
    ? 'newChat.folderPicker.dialogueOrSelectProject'
    : 'newChat.folderPicker.dialogue';
}

export function useDraftProjectDisplayName(
  cwd: string | null | undefined,
  projectOptions: readonly FolderPickerOption[] | undefined,
  deviceLinkDeviceId: string | null,
  remoteHostId: string | null,
): string | null {
  const { aliases } = useProjectAliases();
  if (!cwd || deviceLinkDeviceId || !remoteHostId) {
    return getProjectPickerDisplayName(cwd, projectOptions, deviceLinkDeviceId);
  }
  const localPlatform = window.electronAPI.platform;
  const projectKey = projectIdentityKey('remote', cwd, remoteHostId);
  const alias = normalizeProjectAliases(aliases, localPlatform).get(
    projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
  );
  return alias ?? getProjectPickerDisplayName(cwd, undefined);
}
