import { declaredGhostHostToolGroups, type GhostHostToolGroup, type GhostManifest } from './manifest.js';
import { GHOST_FEATURE_MODELS_PUBLIC_PRICES } from './modelPrices.js';

export const GHOST_SESSION_TASK_KINDS = [
  'chat',
  'im',
  'scheduler',
  'companion',
  'orca_lead',
  'orca_worker',
  'plugin_task',
  'learn',
] as const;

export type GhostSessionTaskKind = (typeof GHOST_SESSION_TASK_KINDS)[number];

const IM_SESSION_SOURCES: ReadonlySet<string> = new Set([
  'feishu',
  'slack',
  'telegram',
  'x',
  'discord',
  'discord-hook',
  'wechat',
  'dingtalk',
  'wecom',
  'wecom-hook',
  'dingtalk-hook',
  'taptap-hook',
  'imessage',
]);

export function deriveGhostSessionTaskKind(input: {
  source?: string | null;
  orcaRole?: string | null;
  isCompanion?: boolean;
}): GhostSessionTaskKind {
  if (input.orcaRole === 'worker') return 'orca_worker';
  if (input.orcaRole === 'lead') return 'orca_lead';
  if (input.isCompanion === true || input.source === 'bot') return 'companion';
  if (input.source === 'scheduler') return 'scheduler';
  if (input.source === 'learn') return 'learn';
  if (input.source === 'plugin' || input.source === 'plugin-page') return 'plugin_task';
  if (typeof input.source === 'string' && IM_SESSION_SOURCES.has(input.source)) return 'im';
  return 'chat';
}

export interface GhostSessionContextInjected {
  session_id: string | null;
  device_id?: string;
  workdir: string | null;
  shared_workspace?: { project_root: string; platform: 'win32' | 'linux' | 'darwin' };
  workdir_is_local: boolean;
  workdir_is_read_only: boolean;
  goal_active?: boolean;
  workspace_kind?: 'project' | 'dialogue';
  task_kind?: GhostSessionTaskKind;
  has_tags?: boolean;
  title_customized?: boolean;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
  has_worktree?: boolean;
}

export interface GhostSessionContextSnapshotInput {
  workingDir: string | null;
  remoteHostId: string | null;
  deviceId?: string | null;
  sharedWorkspace?: { workingDir: string; projectRoot: string; platform: 'win32' | 'linux' | 'darwin' };
  workdirIsReadOnly: boolean;
  goalActive?: boolean;
  workspaceKind?: 'project' | 'dialogue' | null;
  taskKind?: GhostSessionTaskKind | null;
  hasTags?: boolean;
  titleCustomized?: boolean;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
  hasWorktree?: boolean;
}

export interface GhostSessionRawSnapshot {
  workingDir: string | null;
  remoteHostId: string | null;
  deviceId?: string | null;
  workspaceKind?: 'project' | 'dialogue' | null;
  status?: 'active' | 'archived' | 'deleted' | null;
  source?: string | null;
  orcaRole?: 'lead' | 'worker' | null;
  titleSource?: 'default' | 'auto' | 'user' | null;
  pinnedAt?: number | null;
  hiddenAt?: number | null;
  worktreePath?: string | null;
  hasTags?: boolean;
  isCompanion?: boolean;
}

export function toGhostSessionContextSnapshot(
  snapshot: GhostSessionRawSnapshot,
  extra: { workdirIsReadOnly: boolean; goalActive?: boolean },
): GhostSessionContextSnapshotInput {
  const hasMetadata =
    snapshot.workspaceKind !== undefined ||
    snapshot.status !== undefined ||
    snapshot.source !== undefined ||
    snapshot.orcaRole !== undefined ||
    snapshot.titleSource !== undefined ||
    snapshot.pinnedAt !== undefined ||
    snapshot.hiddenAt !== undefined ||
    snapshot.worktreePath !== undefined ||
    snapshot.hasTags !== undefined ||
    snapshot.isCompanion !== undefined;

  return {
    workingDir: snapshot.workingDir ?? null,
    remoteHostId: snapshot.remoteHostId ?? null,
    ...(typeof snapshot.deviceId === 'string' && snapshot.deviceId.trim() ? { deviceId: snapshot.deviceId } : {}),
    workdirIsReadOnly: extra.workdirIsReadOnly,
    ...(extra.goalActive === true ? { goalActive: true } : {}),
    ...(snapshot.workspaceKind === 'project' || snapshot.workspaceKind === 'dialogue'
      ? { workspaceKind: snapshot.workspaceKind }
      : {}),
    ...(snapshot.source !== undefined || snapshot.orcaRole !== undefined || snapshot.isCompanion !== undefined
      ? {
          taskKind: deriveGhostSessionTaskKind({
            source: snapshot.source,
            orcaRole: snapshot.orcaRole,
            isCompanion: snapshot.isCompanion,
          }),
        }
      : {}),
    ...(typeof snapshot.hasTags === 'boolean' ? { hasTags: snapshot.hasTags } : {}),
    ...(snapshot.titleSource !== undefined ? { titleCustomized: snapshot.titleSource === 'user' } : {}),
    ...(snapshot.pinnedAt !== undefined ? { pinned: snapshot.pinnedAt !== null } : {}),
    ...(snapshot.status !== undefined ? { archived: snapshot.status === 'archived' } : {}),
    ...(snapshot.hiddenAt !== undefined ? { hidden: snapshot.hiddenAt !== null } : {}),
    ...(snapshot.worktreePath !== undefined
      ? { hasWorktree: typeof snapshot.worktreePath === 'string' && snapshot.worktreePath.length > 0 }
      : hasMetadata
        ? {}
        : {}),
  };
}

const sharedStagingPath = /[\\/]device-share-workspaces[\\/]+(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)(?:[\\/]|$)/i;

export function deriveGhostSessionContext(
  sessionId: string | null,
  fallbackWorkdir: string | null,
  snapshot: GhostSessionContextSnapshotInput | null,
  remoteDeviceId?: string | null,
): GhostSessionContextInjected {
  const deviceId = typeof remoteDeviceId === 'string' && remoteDeviceId.trim()
    ? remoteDeviceId
    : typeof snapshot?.deviceId === 'string' && snapshot.deviceId.trim() ? snapshot.deviceId : undefined;
  if (sessionId && snapshot?.sharedWorkspace && !deviceId) {
    const { workingDir, projectRoot, platform } = snapshot.sharedWorkspace;
    return { session_id: sessionId, workdir: workingDir, workdir_is_local: false, workdir_is_read_only: true,
      shared_workspace: { project_root: projectRoot, platform } };
  }
  if (sharedStagingPath.test(snapshot?.workingDir ?? fallbackWorkdir ?? '')) {
    return { session_id: sessionId, workdir: null, workdir_is_local: false, workdir_is_read_only: true };
  }
  if (deviceId) {
    return {
      session_id: sessionId,
      device_id: deviceId,
      workdir: snapshot?.workingDir ?? fallbackWorkdir,
      workdir_is_local: false,
      workdir_is_read_only: true,
    };
  }
  if (!sessionId) {
    return {
      session_id: null,
      workdir: fallbackWorkdir,
      workdir_is_local: false,
      workdir_is_read_only: true,
    };
  }
  if (!snapshot) {
    return {
      session_id: sessionId,
      workdir: fallbackWorkdir,
      workdir_is_local: false,
      workdir_is_read_only: true,
    };
  }
  return {
    session_id: sessionId,
    workdir: snapshot.workingDir,
    workdir_is_local: snapshot.remoteHostId === null && snapshot.workingDir !== null,
    workdir_is_read_only: snapshot.workdirIsReadOnly,
    ...(snapshot.goalActive === true ? { goal_active: true } : {}),
    ...(snapshot.workspaceKind === 'project' || snapshot.workspaceKind === 'dialogue'
      ? { workspace_kind: snapshot.workspaceKind }
      : {}),
    ...(snapshot.taskKind ? { task_kind: snapshot.taskKind } : {}),
    ...(typeof snapshot.hasTags === 'boolean' ? { has_tags: snapshot.hasTags } : {}),
    ...(typeof snapshot.titleCustomized === 'boolean' ? { title_customized: snapshot.titleCustomized } : {}),
    ...(typeof snapshot.pinned === 'boolean' ? { pinned: snapshot.pinned } : {}),
    ...(typeof snapshot.archived === 'boolean' ? { archived: snapshot.archived } : {}),
    ...(typeof snapshot.hidden === 'boolean' ? { hidden: snapshot.hidden } : {}),
    ...(typeof snapshot.hasWorktree === 'boolean' ? { has_worktree: snapshot.hasWorktree } : {}),
  };
}

export const GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION = 1 as const;

export type GhostHostKind = 'desktop' | 'headless';

export interface GhostHostSurfaces {
  card: boolean;
  mcpApps: boolean;
  nativeUi: boolean;
  pick: boolean;
  form: boolean;
  mobileRelay: boolean;
}

export interface GhostHostFeatureFlags {
  'task.autoRenameGuard': boolean;
  'task.contextSnapshot': boolean;
  'scheduler.dedicatedSession': boolean;
  'scheduler.modelGroup': boolean;
  'scheduler.prTrigger': boolean;
  'models.remoteRoutes': boolean;
  [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: boolean;
  'models.byokPluginRelay'?: boolean;
  'tasks.hiddenTasks': boolean;
  'tasks.pluginDefaultModel': boolean;
  'card.liveSlots': boolean;
  'card.taskArchive': boolean;
  'card.copyLink': boolean;
  'card.taskPr'?: boolean;
  'plugin.selfUpdate'?: boolean;
}

export interface GhostHostCatalogServiceEntry {
  group: GhostHostToolGroup;
  server: string;
  available: boolean;
  reason?: 'unsupported' | 'disabled' | 'unavailable';
  tools: readonly string[];
}

export interface GhostHostDeclaredToolService {
  group: GhostHostToolGroup;
  server: string;
  available: boolean;
  reason?: 'unsupported' | 'disabled' | 'unavailable';
  tools: string[];
}

export interface GhostHostCapabilitiesResult {
  ok: true;
  protocolVersion: typeof GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION;
  hostVersion: string;
  hostKind: GhostHostKind;
  surfaces: GhostHostSurfaces;
  features: GhostHostFeatureFlags;
  hostTools: GhostHostDeclaredToolService[];
}

export interface BuildGhostHostCapabilitiesInput {
  hostVersion: string;
  hostKind: GhostHostKind;
  surfaces: GhostHostSurfaces;
  features: GhostHostFeatureFlags;
  manifest?: Pick<GhostManifest, 'agent'> | null;
  catalogServices?: readonly GhostHostCatalogServiceEntry[];
}

export function buildGhostHostCapabilities(
  input: BuildGhostHostCapabilitiesInput,
): GhostHostCapabilitiesResult {
  const declared = input.manifest ? new Set<GhostHostToolGroup>(declaredGhostHostToolGroups(input.manifest)) : new Set<GhostHostToolGroup>();
  const hostTools: GhostHostDeclaredToolService[] = [];
  for (const service of input.catalogServices ?? []) {
    if (!declared.has(service.group)) continue;
    hostTools.push({
      group: service.group,
      server: service.server,
      available: service.available === true,
      ...(service.available !== true && service.reason ? { reason: service.reason } : {}),
      tools: service.available === true ? [...service.tools] : [],
    });
  }
  return {
    ok: true,
    protocolVersion: GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION,
    hostVersion: input.hostVersion,
    hostKind: input.hostKind,
    surfaces: {
      card: input.surfaces.card === true,
      mcpApps: input.surfaces.mcpApps === true,
      nativeUi: input.surfaces.nativeUi === true,
      pick: input.surfaces.pick === true,
      form: input.surfaces.form === true,
      mobileRelay: input.surfaces.mobileRelay === true,
    },
    features: {
      'task.autoRenameGuard': input.features['task.autoRenameGuard'] === true,
      'task.contextSnapshot': input.features['task.contextSnapshot'] === true,
      'scheduler.dedicatedSession': input.features['scheduler.dedicatedSession'] === true,
      'scheduler.modelGroup': input.features['scheduler.modelGroup'] === true,
      'scheduler.prTrigger': input.features['scheduler.prTrigger'] === true,
      'models.remoteRoutes': input.features['models.remoteRoutes'] === true,
      [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: input.features[GHOST_FEATURE_MODELS_PUBLIC_PRICES] === true,
      'models.byokPluginRelay': input.features['models.byokPluginRelay'] === true,
      'tasks.hiddenTasks': input.features['tasks.hiddenTasks'] === true,
      'tasks.pluginDefaultModel': input.features['tasks.pluginDefaultModel'] === true,
      'card.liveSlots': input.features['card.liveSlots'] === true,
      'card.taskArchive': input.features['card.taskArchive'] === true,
      'card.copyLink': input.features['card.copyLink'] === true,
      'card.taskPr': input.hostKind === 'desktop' && input.surfaces.card === true && input.features['card.taskPr'] === true,
      'plugin.selfUpdate': input.hostKind === 'desktop' && input.features['plugin.selfUpdate'] === true,
    },
    hostTools,
  };
}
