import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { deviceDisplayName } from '@/device-link/deviceName';
import type { RemoteSession } from '@/session/types';
import { isSharedTaskPeer } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { createSessionListTranslator, localizeRemoteSessionListItem } from '@/session/sessionList';
import {
  buildMobileHomePresentation as buildMobileHomePresentationShared,
  buildProjectGroups,
  mobileHomeSessionProjectKey,
  buildMobileHomeFilterIndex as buildSharedFilterIndex,
  MOBILE_HOME_ALL_DEVICES,
  type MobileHomeDeviceLike,
  type MobileHomeFilterOptions,
  sessionMatchesProjectDir,
  type MobileHomeSessionLike,
  type MobileHomeNoDeviceContext,
  type MobileHomeOptions,
  type MobileHomePresentation,
} from '@cindy/maker-shared/mobile-home';
import { timedHomeBuild } from '@/debug/jankMetrics';

export * from '@cindy/maker-shared/mobile-home';

function createProjectDeviceNamer(): (deviceId: string, name: string) => string {
  const names = new Map<string, Map<string, string>>();
  return (deviceId, name) => {
    const namesForDevice = names.get(deviceId) ?? new Map<string, string>();
    names.set(deviceId, namesForDevice);
    const displayName = namesForDevice.get(name) ?? deviceDisplayName(deviceId, name);
    namesForDevice.set(name, displayName);
    return displayName;
  };
}

function localizedProjectLabels(
  project: Pick<MobileHomePresentation['projects'][number], 'deviceId' | 'deviceName' | 'workingDir' | 'kind' | 'title'>
    & { sessions: readonly { session: MobileHomeSessionLike }[] },
  options: MobileHomeFilterOptions,
  nameDevice: (deviceId: string, name: string) => string,
) {
  const sourceDeviceName = (project.sessions[0]?.session as MobileHomeSessionLike | undefined)?.deviceLinkDeviceName
    ?? (project.deviceId
      ? options.devices?.find((device) => device.deviceId === project.deviceId)?.name
      : undefined);
  const deviceName = sourceDeviceName == null
    ? i18n.t('devices.presentation.home.unknownComputer')
    : nameDevice(project.deviceId ?? '', project.deviceName);
  const workingDir = project.workingDir;
  return {
    deviceName,
    subtitle: [deviceName, workingDir].filter(Boolean).join(' · '),
    title: project.kind === 'cindy-make'
      ? i18n.t('devices.presentation.home.cindyMake')
      : project.workingDir
        ? project.title
        : i18n.t('devices.presentation.home.uncategorizedProject'),
  };
}

export const buildMobileHomeFilterIndex = timedHomeBuild((options: MobileHomeFilterOptions) => {
  const selectedDeviceId = options.selectedDeviceId && isSharedTaskPeer(options.selectedDeviceId)
    ? null : options.selectedDeviceId;
  const index = buildSharedFilterIndex({ ...options, selectedDeviceId });
  const nameDevice = createProjectDeviceNamer();
  return {
    ...index,
    projects: index.projects.map(project => ({
      key: project.key, sessionCount: project.sessionCount, workingDir: project.workingDir,
      ...localizedProjectLabels(project, options, nameDevice),
    })),
  };
});

export const buildMobileHomePresentation = timedHomeBuild((options: MobileHomeOptions): MobileHomePresentation => {
  const now = options.now ?? Date.now();
  const translate = createSessionListTranslator();
  const selectedDeviceId = options.selectedDeviceId && isSharedTaskPeer(options.selectedDeviceId)
    ? null : options.selectedDeviceId;
  const base = buildMobileHomePresentationShared({ ...options, selectedDeviceId, localizer: mobilePresentationLocalizer });
  const ownDeviceFilters = base.deviceFilters.filter((filter) => !filter.deviceId || !isSharedTaskPeer(filter.deviceId));
  const deviceNameSources = ownDeviceFilters.flatMap((filter) => filter.deviceId ? [{
    deviceId: filter.deviceId, name: filter.label,
  }] : []);
  const deviceFilters = ownDeviceFilters.map((filter) => ({
    ...filter,
    label: filter.deviceId === null ? i18n.t('devices.presentation.home.allDevices') : deviceDisplayName(filter.deviceId, filter.label, deviceNameSources),
    statusLabel: filter.waitingCount > 0
      ? i18n.t('devices.presentation.home.waitingCount', { count: filter.waitingCount })
      : filter.deviceId === null
        ? i18n.t('devices.presentation.home.allComputers')
        : filter.statusLabel === '已同步'
          ? i18n.t('devices.presentation.home.synced')
          : filter.statusLabel,
  }));
  const primaryDevice = base.primaryDevice
    ? deviceFilters.find((item) => item.id === base.primaryDevice?.id) ?? null
    : null;
  const empty = localizedHomeEmpty(base.emptyKind, base.emptyNoDevice);
  const nameDevice = createProjectDeviceNamer();
  return {
    ...base,
    chats: base.chats.map((item) => localizeRemoteSessionListItem(item, now, translate)),
    deviceFilters,
    emptyCopy: empty.copy,
    emptyTitle: empty.title,
    pinned: base.pinned.map((item) => localizeRemoteSessionListItem(item, now, translate)),
    primaryDevice,
    projects: base.projects.map((project) => {
      return {
        ...project,
        ...localizedProjectLabels(project, options, nameDevice),
        sessions: project.sessions.map((item) => localizeRemoteSessionListItem(item, now, translate)),
      };
    }),
  };
});

function localizedHomeEmpty(
  kind: MobileHomePresentation['emptyKind'],
  noDevice: MobileHomeNoDeviceContext | null,
): { title: string; copy: string } {
  if (kind !== 'noDevice' || !noDevice) {
    return {
      title: i18n.t(`devices.presentation.home.empty.${kind}.title`),
      copy: i18n.t(`devices.presentation.home.empty.${kind}.copy`),
    };
  }
  const names = formatDeviceNames(noDevice.devices.map((device) => device.name));
  return {
    title: i18n.t(`devices.presentation.home.noDevice.${noDevice.reason}.title`),
    copy: i18n.t(`devices.presentation.home.noDevice.${noDevice.reason}.copy`, { names }),
  };
}

function formatDeviceNames(names: readonly string[]): string {
  if (names.length === 0) return '';
  const quoted = names.map((name) => `“${name}”`);
  try {
    return new Intl.ListFormat(i18n.resolvedLanguage || i18n.language, {
      style: 'long',
      type: 'conjunction',
    }).format(quoted);
  } catch {
    return quoted.join(', ');
  }
}

export function resolveMobileHomePrimaryDevice(
  devices: readonly MobileHomeDeviceLike[],
  sessions: readonly MobileHomeSessionLike[],
  selectedDeviceId: string | null | undefined,
): { deviceId: string; label: string } | null {
  const ownDevices = devices.filter((device) => !isSharedTaskPeer(device.deviceId));
  const targetId = selectedDeviceId && selectedDeviceId !== MOBILE_HOME_ALL_DEVICES && !isSharedTaskPeer(selectedDeviceId)
    ? selectedDeviceId
    : null;
  const pick = (device: MobileHomeDeviceLike) => ({
    deviceId: device.deviceId,
    label: deviceDisplayName(device.deviceId, device.name, ownDevices),
  });
  if (targetId) {
    const selected = ownDevices.find((device) => device.deviceId === targetId);
    if (selected) return selected.canOpen !== false ? pick(selected) : null;
    if (sessions.some((session) =>
      session.status !== 'deleted' && (session.canonicalDeviceId ?? session.deviceLinkDeviceId) === targetId,
    )) {
      return null;
    }
  }
  const first = ownDevices.find((device) => device.canOpen !== false);
  return first ? pick(first) : null;
}

export function excludeOrcaWorkerSessions<T extends Pick<RemoteSession, 'id' | 'orcaRole' | 'orcaRemoteLead'>>(
  sessions: readonly T[],
  visibleWorkers?: ReadonlySet<string>,
): T[] {
  return sessions.filter((session) => isTaskListSession(session) || visibleWorkers?.has(session.id));
}

export function selectVisibleDeviceSessions<
  T extends Pick<RemoteSession, 'id' | 'orcaRole' | 'orcaRemoteLead' | 'canonicalDeviceId' | 'deviceLinkDeviceId' | 'workingDir' | 'projectDir'>,
>(
  sessions: readonly T[],
  deviceId: string,
  projectWorkingDir?: string | null,
  visibleWorkers?: ReadonlySet<string>,
): T[] {
  return excludeOrcaWorkerSessions(sessions, visibleWorkers).filter((session) =>
    (session.canonicalDeviceId ?? session.deviceLinkDeviceId) === deviceId
    && (!projectWorkingDir || sessionMatchesProjectDir(session, projectWorkingDir)));
}

export function pinnedMobileProjects(
  home: MobileHomePresentation,
  keys: ReadonlySet<string>,
  options: MobileHomeOptions,
): MobileHomePresentation['projects'] {
  if (keys.size === 0) return [];
  const projects = home.projects.filter(project => project.kind !== 'cindy-make' && keys.has(project.key));
  const present = new Set(projects.map(project => project.key));
  const missing = home.pinned.filter(item => {
    const key = mobileHomeSessionProjectKey(item.session);
    return key !== null && keys.has(key) && !present.has(key);
  });
  if (!missing.length) return projects;
  const nameDevice = createProjectDeviceNamer();
  for (const project of buildProjectGroups(missing, options.devices ?? [], options.sessions, options.projectAliases)) {
    if (project.kind === 'cindy-make') continue;
    projects.push({
      ...project,
      ...localizedProjectLabels(project, options, nameDevice),
      sessions: [],
      pendingInteractionCount: 0,
      sessionCount: 0,
    });
  }
  return projects;
}
