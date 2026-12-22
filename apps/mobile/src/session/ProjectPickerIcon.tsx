import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  defaultProjectColor,
  defaultProjectLetters,
  isProjectImage,
  isProjectImageDraft,
  parseProjectLetters,
  parseProjectSymbol,
  projectAliasComparisonKey,
  projectIconInk,
  resolveProjectIcon,
  type ProjectIconColor,
} from '@cindy/maker-shared/project-alias-sync';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import type { ThemeColors } from '@/theme';
import {
  getAutomaticProjectIconCacheVersion,
  hasCachedAutomaticProjectIcon,
  prefetchAutomaticProjectIcon,
  ProjectIcon,
  projectIconColor,
  subscribeAutomaticProjectIconCache,
} from './ProjectIcon';
import { useRemoteDeviceProjectAliasSnapshot } from './remoteProjectAliases';

export type ProjectPickerNativeIconSpec =
  | { kind: 'letters'; text: string; color: ProjectIconColor }
  | { kind: 'emoji'; text: string }
  | { kind: 'host' };

function hexWithAlpha(hex: string, alpha: number): string {
  const normalized = hex.trim();
  const match = /^#([0-9a-fA-F]{6})$/.exec(normalized);
  if (!match) return normalized;
  const value = Number.parseInt(match[1]!, 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function resolveNativeProjectLetterColors(
  colors: ThemeColors,
  mode: 'light' | 'dark',
  color: ProjectIconColor,
): { foreground: string; background: string } {
  const white = color === 'white';
  const rawColor = projectIconColor(colors, color) ?? colors.textPrimary;
  const ink = color === 'default'
    ? colors.textPrimary
    : projectIconInk(rawColor, mode === 'dark');
  return {
    foreground: white ? (colors.taskTagWhiteCheck ?? colors.textPrimary) : ink,
    background: white ? (colors.taskTagWhite ?? colors.surfaceElevated) : hexWithAlpha(ink, 0.14),
  };
}

export function useProjectPickerIconSpecs(
  deviceId: string,
  workspaces: readonly { workingDir: string; title?: string; remoteHostId?: string | null }[],
  enabled = true,
): readonly ProjectPickerNativeIconSpec[] {
  const { invoke } = useDeviceLinkActions();
  const info = useRemoteDeviceProjectAliasSnapshot(deviceId);
  const autoIconVersion = useSyncExternalStore(
    subscribeAutomaticProjectIconCache,
    getAutomaticProjectIconCacheVersion,
    getAutomaticProjectIconCacheVersion,
  );
  const automaticEnabled = (info?.settingsVersion ?? 0) >= 4;
  useEffect(() => {
    if (!enabled || !automaticEnabled || !deviceId) return;
    for (const workspace of workspaces) {
      const projectKey = workspace.remoteHostId
        ? `remote:${encodeURIComponent(workspace.remoteHostId)}:${workspace.workingDir}`
        : `local:${workspace.workingDir}`;
      if (resolveProjectIcon(info, projectKey) === null) {
        prefetchAutomaticProjectIcon(deviceId, projectKey, invoke);
      }
    }
  }, [automaticEnabled, deviceId, enabled, info, invoke, workspaces]);
  return useMemo(
    () => {
      void autoIconVersion;
      return workspaces.map((workspace): ProjectPickerNativeIconSpec => {
        const projectKey = workspace.remoteHostId
          ? `remote:${encodeURIComponent(workspace.remoteHostId)}:${workspace.workingDir}`
          : `local:${workspace.workingDir}`;
        const value = resolveProjectIcon(info, projectKey);
        if (
          (value && (parseProjectSymbol(value) !== null || isProjectImage(value) || isProjectImageDraft(value)))
          || (value === null && automaticEnabled && hasCachedAutomaticProjectIcon(deviceId, projectKey))
        ) {
          return { kind: 'host' };
        }
        const key = info && projectAliasComparisonKey(projectKey, info.platform);
        const alias = info?.aliases.find((row) => projectAliasComparisonKey(row.projectKey, info.platform) === key)?.alias;
        const name = alias || workspace.title || workspace.workingDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || workspace.workingDir;
        const letters = parseProjectLetters(value) ?? (!value ? {
          text: defaultProjectLetters(name),
          color: defaultProjectColor(name),
        } : null);
        if (letters) return { kind: 'letters', text: letters.text, color: letters.color };
        return value ? { kind: 'emoji', text: value } : { kind: 'host' };
      });
    },
    [automaticEnabled, autoIconVersion, deviceId, info, workspaces],
  );
}

export function ProjectPickerIcon({ deviceId, workingDir, title, remoteHostId, size = 24 }: {
  deviceId: string; workingDir: string; title?: string; remoteHostId?: string | null; size?: number;
}) {
  const info = useRemoteDeviceProjectAliasSnapshot(deviceId);
  const projectKey = remoteHostId ? `remote:${encodeURIComponent(remoteHostId)}:${workingDir}` : `local:${workingDir}`;
  const key = info && projectAliasComparisonKey(projectKey, info.platform);
  const alias = info?.aliases.find(row => projectAliasComparisonKey(row.projectKey, info.platform) === key)?.alias;
  const name = alias || title || workingDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || workingDir;
  return <ProjectIcon value={resolveProjectIcon(info, projectKey)} projectKey={projectKey}
    projectName={name} deviceId={deviceId}
    automaticEnabled={(info?.settingsVersion ?? 0) >= 4} size={size} />;
}
