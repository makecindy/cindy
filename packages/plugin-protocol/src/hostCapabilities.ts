import { declaredGhostHostToolGroups, type GhostHostToolGroup, type GhostManifest } from './manifest.js';
import { GHOST_FEATURE_MODELS_PUBLIC_PRICES } from './modelPrices.js';

/** Low-cardinality task kinds exposed via read-only session context (no content/PII). */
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
  'imessage',
]);

/** Derive a stable, low-cardinality task kind from host session metadata. */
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

/**
 * Host-minted read-only session context injected into `args.session_context` when
 * a plugin declares `sessionContext: true`.
 *
 * Security invariants:
 * - Never includes message content, title text, tag labels, credentials, or cross-session data.
 * - `workdir_is_local` and `workdir_is_read_only` always fail closed (`false` / `true`)
 *   when the host cannot prove local ownership or writability.
 */
export interface GhostSessionContextInjected {
  session_id: string | null;
  workdir: string | null;
  workdir_is_local: boolean;
  workdir_is_read_only: boolean;
  /** True only when the host proves an active `/goal` on this session; omitted otherwise. */
  goal_active?: boolean;
  /** Session workspace classification (`project` vs `dialogue`). */
  workspace_kind?: 'project' | 'dialogue';
  /** Low-cardinality task kind (`chat`, `im`, `scheduler`, `companion`, `orca_lead`, `orca_worker`, `plugin_task`, `learn`). */
  task_kind?: GhostSessionTaskKind;
  /** True when the session has at least one active user tag; false when proven untagged; omitted if unknown/older host. */
  has_tags?: boolean;
  /** True when the session title was explicitly set by the user (`title_source === 'user'`). */
  title_customized?: boolean;
  /** True when the session is pinned. */
  pinned?: boolean;
  /** True when the session status is `archived`. */
  archived?: boolean;
  /** True when the session is hidden (`hidden_at IS NOT NULL`). */
  hidden?: boolean;
  /** True when the session has a managed git worktree path attached. */
  has_worktree?: boolean;
}

export interface GhostSessionContextSnapshotInput {
  workingDir: string | null;
  remoteHostId: string | null;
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

/**
 * Shared raw session snapshot shape produced by `getSessionFsSnapshot` across
 * Desktop and Node Host, converted into `GhostSessionContextSnapshotInput`.
 */
export interface GhostSessionRawSnapshot {
  workingDir: string | null;
  remoteHostId: string | null;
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

/** Convert a raw DB session snapshot into the canonical `deriveGhostSessionContext` input. */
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

/**
 * Pure derivation of host-minted `args.session_context`.
 * - Missing `sessionId` or missing snapshot always fails closed (`workdir_is_local: false`, `workdir_is_read_only: true`).
 * - Optional metadata fields are emitted only when provided on `snapshot`, preserving full compatibility with minimal snapshots.
 */
export function deriveGhostSessionContext(
  sessionId: string | null,
  fallbackWorkdir: string | null,
  snapshot: GhostSessionContextSnapshotInput | null,
): GhostSessionContextInjected {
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

/** Protocol version for Tier 0 zero-permission host capability negotiation (`cindy.host.capabilities()`). */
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
  /** `set_current_session_title({ mode: 'auto' })` enforces host-level tag/user-title/status guards. */
  'task.autoRenameGuard': boolean;
  /** `args.session_context` carries unified read-only task snapshot metadata (`has_tags`, `title_customized`, `task_kind`, etc.). */
  'task.contextSnapshot': boolean;
  /** `cindy_scheduler` supports native `dedicatedSession` binding on `schedule_create`. */
  'scheduler.dedicatedSession': boolean;
  /** `cindy_scheduler` supports `modelGroup` routing on schedules. */
  'scheduler.modelGroup': boolean;
  /** `cindy_scheduler` supports `prTrigger` on schedules. */
  'scheduler.prTrigger': boolean;
  /** `/agent-models` and `pickModel` support remote `agentDeviceId` routes. */
  'models.remoteRoutes': boolean;
  /** The `model-prices` Host service serves the public registry price catalog (public reference prices only) to approved plugins. */
  [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: boolean;
  /** The local execution host implements enterprise Anthropic Messages relay. */
  'models.enterprisePluginRelay'?: boolean;
  /** `cindy.tasks` supports hidden background tasks (`agent.hiddenTasks`). */
  'tasks.hiddenTasks': boolean;
  /** `cindy.tasks.setModel` supports `'plugin-default'` sentinel route. */
  'tasks.pluginDefaultModel': boolean;
  /** Chat cards support host-managed live slots and progressive attributes. */
  'card.liveSlots': boolean;
  /** Chat cards support host-managed `data-ghost-task-archive`. */
  'card.taskArchive': boolean;
  /** Chat cards support host-managed `data-ghost-copy-link`. */
  'card.copyLink': boolean;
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
  /** Availability & tool list strictly scoped to groups declared by the calling plugin (no fingerprinting of undeclared services). */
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

/**
 * Pure builder for Tier 0 `cindy.host.capabilities()` responses shared across Desktop and Node Host.
 * Filters `hostTools` strictly to groups declared in the calling plugin's manifest so plugins cannot
 * fingerprint which undeclared host services (e.g., computer/ssh/browser) the user enabled.
 */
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
      'models.enterprisePluginRelay': input.features['models.enterprisePluginRelay'] === true,
      'tasks.hiddenTasks': input.features['tasks.hiddenTasks'] === true,
      'tasks.pluginDefaultModel': input.features['tasks.pluginDefaultModel'] === true,
      'card.liveSlots': input.features['card.liveSlots'] === true,
      'card.taskArchive': input.features['card.taskArchive'] === true,
      'card.copyLink': input.features['card.copyLink'] === true,
    },
    hostTools,
  };
}
