import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { composerSlashInvocationName, leadingSlashInvocation } from '@cindy/maker-shared/composer-palette';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { buildComposerPaletteCacheKey } from './composerPaletteCache';
import { deviceDisplayName } from '@/device-link/deviceName';
import { isSharedTaskPeer, type PresenceSnapshot } from '@cindy/device-link';
import {
  compareDevicesByName,
  isCindyApp,
  isControllableDevice,
  isMobilePlatform,
} from '@cindy/maker-shared/device-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { modelNeedsReselection } from './modelReselection';
import { isBoundByokRoute } from './pluginEngines';
import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';
import { collapseWorktreeDirForGrouping, sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { normalizeProjectOrderPath } from '@cindy/maker-shared/project-order-sync';
import { resolveProjectAliasForSessions, type ProjectAliasDisplayIndex } from '@cindy/maker-shared/project-alias-sync';
import { remoteProjectAlias } from '@cindy/maker-shared/mobile-home';
import {
  DEFAULT_DRAFT_SESSION_TITLE,
  deriveOptimisticSessionTitle,
} from '@cindy/maker-shared/session-title';
import { i18n } from '@/i18n';
import type {
  CreateSessionOptions,
  MobileMakerTransport,
  RemoteDirectoryDrive,
  RemoteDirectoryEntry,
} from '@/device-link/mobileMakerTransport';
import type { DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import type { MobileModelOption } from './agentCapabilities';
import { isCindyAutoModelId, providerCatalogId } from '@cindy/model-providers/provider-identity';
import { effectiveSourceIdForModel, movedCindyAutoSourceId, type ProviderView } from '@cindy/model-providers/registry';
import { reconcileEffortForModel, type ProviderModelRow } from './providerModelSections';
import { toIsoTimestamp } from './sessionTimestamps';
import type { RemoteSession } from './types';
import type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';

export type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';
export type NewSessionWorkspaceKind = 'project' | 'dialogue';

export const NEW_SESSION_AGENT_OPTIONS: readonly { kind: NewSessionAgentKind; label: string }[] = [
  { kind: 'claude-code', label: 'Claude' },
  { kind: 'codex', label: 'Codex' },
  { kind: 'pi', label: 'Pi' },
];

export function availableNewSessionAgentOptions(
  available: ReadonlySet<NewSessionAgentKind> | null,
): readonly { kind: NewSessionAgentKind; label: string }[] {
  if (!available) return NEW_SESSION_AGENT_OPTIONS;
  const filtered = NEW_SESSION_AGENT_OPTIONS.filter((option) => available.has(option.kind));
  return filtered.length > 0 ? filtered : NEW_SESSION_AGENT_OPTIONS.filter((o) => o.kind === 'claude-code');
}

export interface NewSessionDraft {
  agentKind: NewSessionAgentKind;
  workspaceKind: NewSessionWorkspaceKind;
  workingDir: string;
  model: string;
  providerId: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  firstMessage: string;
  selectedSkill?: { name: string; invocation: string; context: string } | null;
  extraDirs?: string[];
  agentDeviceId?: string | null;
  pluginEngine?: NewSessionPluginEngine | null;
  modelGroup?: NewSessionDraftModelGroup | null;
  voiceDictation?: true;
}

export interface NewSessionModelGroupSelection {
  id: string;
  name?: string;
}

export interface NewSessionDraftModelGroup extends NewSessionModelGroupSelection {
  effort?: string;
}

export interface NewSessionPluginEngine {
  providerId: string;
  model: string;
  effort: string;
  permissionMode: string;
  agentDeviceId?: string | null;
}

export function applyPluginEnginePick(
  draft: NewSessionDraft,
  pick: NewSessionPluginEngine | null,
): NewSessionDraft {
  if (!pick) {
    if (!draft.pluginEngine) return draft;
    const { pluginEngine: _pluginEngine, agentDeviceId: _agentDeviceId, ...rest } = draft;
    return rest;
  }
  return { ...draft, pluginEngine: pick, agentDeviceId: pick.agentDeviceId ?? null };
}

export async function lookupMobileSkillInvocation(
  maker: Pick<MobileMakerTransport, 'listAgentSkills'>,
  agentKind: NewSessionAgentKind | 'acp',
  workingDir: string,
  name: string,
): Promise<string> {
  const result = await maker.listAgentSkills(agentKind, { ...(workingDir ? { workingDir } : {}) });
  if (!result.success) throw new Error(result.error || 'Skill list unavailable');
  const match = result.skills?.find(item => item.kind === 'agent-skill' && item.name === name && item.enabled !== false);
  return match ? composerSlashInvocationName(match) : name;
}

export async function resolveNewSessionSkillDraft(
  draft: NewSessionDraft,
  deviceId: string,
  maker: Pick<MobileMakerTransport, 'listAgentSkills'>,
): Promise<NewSessionDraft> {
  const skill = draft.selectedSkill;
  if (!skill) return draft;
  const token = leadingSlashInvocation(draft.firstMessage);
  if (!token || (token.name !== skill.name && token.name !== skill.invocation)) return draft;
  const workingDir = draft.workspaceKind === 'project' ? draft.workingDir.trim() : '';
  const targetAgentKind = draft.pluginEngine ? ('acp' as const) : draft.agentKind;
  const targetAgentDeviceId = draft.pluginEngine
    ? (draft.pluginEngine.agentDeviceId ?? null)
    : (draft.agentDeviceId ?? null);
  const context = buildComposerPaletteCacheKey(targetAgentDeviceId || deviceId, targetAgentKind, workingDir);
  let invocation = skill.invocation;
  if (context !== skill.context) {
    invocation = skill.name;
    if (!targetAgentDeviceId) {
      invocation = targetAgentKind === 'acp'
        ? await lookupMobileSkillInvocation(maker, targetAgentKind, workingDir, skill.name).catch(() => skill.name)
        : await lookupMobileSkillInvocation(maker, targetAgentKind, workingDir, skill.name);
    }
  }
  return {
    ...draft,
    firstMessage: draft.firstMessage.slice(0, token.start) + '/' + invocation + draft.firstMessage.slice(token.end),
    selectedSkill: { ...skill, context, invocation },
  };
}

export interface NewSessionRemoteAgentPick {
  deviceId: string;
  agentKind: NewSessionAgentKind;
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export function applyRemoteAgentPick(
  draft: NewSessionDraft,
  pick: NewSessionRemoteAgentPick | null,
): NewSessionDraft {
  if (!pick) return draft;
  const { pluginEngine: _pluginEngine, ...base } = draft;
  return {
    ...base,
    agentKind: pick.agentKind,
    model: pick.model,
    providerId: pick.providerId,
    effort: pick.effort,
    fastMode: pick.fastMode,
    agentDeviceId: pick.deviceId,
  };
}

export interface CreateSessionResult {
  sessionId: string;
  session?: RemoteSession;
  agentKind?: string;
  workDir?: string;
  capabilities?: unknown;
  usedProjectContext?: boolean;
}

export function shouldDeferDialogueRuntimeStart(
  draft: Pick<NewSessionDraft, 'workspaceKind' | 'agentDeviceId' | 'pluginEngine'>,
  options?: { hasPrecreatedWorktree?: boolean; hasOrcaEnable?: boolean },
): boolean {
  return draft.workspaceKind === 'dialogue'
    && !draft.agentDeviceId
    && !draft.pluginEngine
    && !options?.hasPrecreatedWorktree
    && !options?.hasOrcaEnable;
}

export interface NewSessionDeviceOption {
  deviceId: string;
  name: string;
}

export const BUILTIN_AGENT_PERMISSION_MODES: Record<NewSessionAgentKind, readonly string[]> = {
  'claude-code': ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'auto', 'bypassPermissions'],
  pi: ['ask', 'auto', 'bypassPermissions'],
};

export function resolvePermissionModeForNewSessionAgent(
  agentKind: NewSessionAgentKind,
  preferred: string | null | undefined,
  supportedIds?: readonly string[],
): string {
  const options = supportedIds && supportedIds.length > 0
    ? supportedIds
    : BUILTIN_AGENT_PERMISSION_MODES[agentKind];
  return resolvePermissionModeForOptions(preferred, options, 'ask');
}

export const NEW_TASK_DEFAULT_PERMISSIONS = ['auto', 'bypassPermissions'] as const;
export type NewTaskDefaultPermission = (typeof NEW_TASK_DEFAULT_PERMISSIONS)[number];

export function normalizeNewTaskDefaultPermission(value: unknown): NewTaskDefaultPermission | null {
  return NEW_TASK_DEFAULT_PERMISSIONS.find((mode) => mode === value) ?? null;
}

export interface NewSessionStoredPreferences {
  defaultPermissionMode?: NewTaskDefaultPermission | 'unreadable';
  worktreeModeByProject?: Record<string, import('@cindy/maker-shared/worktree-paths').WorktreeMode>;
  agentKind: NewSessionAgentKind | null;
  device: NewSessionDeviceOption | null;
  workspaceKind: NewSessionWorkspaceKind | null;
  lastPermissionMode?: string | null;
  permissionModeByAgent: Partial<Record<NewSessionAgentKind, string>>;
  workingDirByDevice: Record<string, string>;
  workspaceKindByDevice: Record<string, NewSessionWorkspaceKind>;
  remoteAgentByDevice: Record<string, Partial<Record<NewSessionAgentKind, NewSessionRemoteAgentPick>>>;
  pluginEngineByDevice?: Record<string, import('./pluginEngines').MobilePluginEngineSelection>;
  runtimeByDevice?: Record<string, NewSessionRuntime & { fastMode?: boolean | 'ultrafast' }>;
  modelGroupByDevice?: Record<string, NewSessionModelGroupSelection>;
}

function withoutRememberedFullAccess(stored: NewSessionStoredPreferences): NewSessionStoredPreferences {
  const limit = (mode: string) => (mode === 'bypassPermissions' ? 'auto' : mode);
  return {
    ...stored,
    ...(stored.lastPermissionMode ? { lastPermissionMode: limit(stored.lastPermissionMode) } : {}),
    permissionModeByAgent: Object.fromEntries(
      Object.entries(stored.permissionModeByAgent).map(([agent, mode]) => [agent, limit(mode)]),
    ),
  };
}

export function startNewTaskWithDefaultPermission(
  stored: NewSessionStoredPreferences,
  pickedInThisTask?: string | null,
): NewSessionStoredPreferences {
  if (!pickedInThisTask && stored.defaultPermissionMode === 'unreadable') return withoutRememberedFullAccess(stored);
  const permission = pickedInThisTask ?? stored.defaultPermissionMode;
  return permission ? { ...stored, lastPermissionMode: permission } : stored;
}

export function withStartingPermission(draft: NewSessionDraft, permissionMode: string): NewSessionDraft {
  return draft.permissionMode === 'plan' || draft.permissionMode === permissionMode ? draft : { ...draft, permissionMode };
}

export interface NewSessionDraftSummary {
  agentLabel: string;
  canCreate: boolean;
  runtimeLabel: string;
  scopeLabel: string;
  validationMessage: string | null;
  workspaceLabel: string;
}

export interface NewSessionCreatePreview {
  title: string;
  subtitle: string;
  details: string[];
}

export interface NewSessionDraftContentState {
  attachmentCount?: number;
  failedAttachmentName?: string;
}

export function serializeNewSessionDeviceOptions(
  options: readonly NewSessionDeviceOption[],
): string {
  return JSON.stringify(normalizeNewSessionDeviceOptions(options));
}

export function parseNewSessionDeviceOptions(
  value: unknown,
  fallback?: NewSessionDeviceOption | null,
): NewSessionDeviceOption[] {
  return normalizeNewSessionDeviceOptions([
    ...readNewSessionDeviceOptionsParam(value),
    ...(fallback ? [fallback] : []),
  ]);
}

export function mergeLiveNewSessionDeviceOptions(input: {
  routeOptions: readonly NewSessionDeviceOption[];
  presenceSnapshots: readonly PresenceSnapshot[];
  revokedDeviceIds?: ReadonlySet<string>;
  selfDeviceId?: string | null;
  pinnedDeviceIds?: readonly (string | null | undefined)[];
}): NewSessionDeviceOption[] {
  const pinned = new Set<string>();
  for (const id of input.pinnedDeviceIds ?? []) {
    const trimmed = id?.trim();
    if (trimmed) pinned.add(trimmed);
  }
  const revoked = input.revokedDeviceIds ?? new Set<string>();
  const selfId = input.selfDeviceId?.trim() || null;
  const snapshotsById = new Map<string, PresenceSnapshot>();
  for (const snap of input.presenceSnapshots) {
    const id = snap.deviceId.trim();
    if (id) snapshotsById.set(id, snap);
  }
  const isControllablePeer = (snap: PresenceSnapshot): boolean => {
    const id = snap.deviceId.trim();
    if (!id || id === selfId || isSharedTaskPeer(id)) return false;
    return isCindyApp(snap.app) && !isMobilePlatform(snap.platform || null);
  };
  const isLiveControllable = (snap: PresenceSnapshot): boolean => {
    const id = snap.deviceId.trim();
    if (!isControllablePeer(snap) || revoked.has(id)) return false;
    return isControllableDevice({
      deviceId: id,
      name: snap.deviceName,
      platform: snap.platform || null,
      app: snap.app,
      online: snap.online,
      remoteControlEnabled: snap.remoteControlEnabled,
      busy: snap.busy,
      lastSeenAt: null,
      isSelf: false,
    });
  };
  const merged: NewSessionDeviceOption[] = [];
  const seen = new Set<string>();
  for (const option of normalizeNewSessionDeviceOptions(input.routeOptions)) {
    const id = option.deviceId;
    const snap = snapshotsById.get(id);
    if (revoked.has(id) && !pinned.has(id)) continue;
    if (snap && !isLiveControllable(snap) && !pinned.has(id)) continue;
    const liveName = snap?.deviceName?.trim();
    const resolvedName = liveName && liveName !== id ? liveName : option.name;
    merged.push({ deviceId: id, name: deviceDisplayName(id, resolvedName) });
    seen.add(id);
  }
  const additions: NewSessionDeviceOption[] = [];
  for (const [id, snap] of snapshotsById) {
    if (seen.has(id)) continue;
    if (!isLiveControllable(snap) && !(pinned.has(id) && isControllablePeer(snap))) continue;
    additions.push({ deviceId: id, name: deviceDisplayName(id, snap.deviceName) });
  }
  additions.sort(compareDevicesByName);
  return normalizeNewSessionDeviceOptions([...merged, ...additions]);
}

export function normalizeNewSessionAgentKind(value: unknown): NewSessionAgentKind | null {
  return value === 'claude-code' || value === 'codex' || value === 'pi' ? value : null;
}

export function pickNewSessionDefaultDevice(input: {
  deviceOptions: readonly NewSessionDeviceOption[];
  preferredDeviceId?: string | null;
  routeDevice?: NewSessionDeviceOption | null;
  routeDeviceExplicit: boolean;
}): NewSessionDeviceOption | null {
  const preferred = input.preferredDeviceId
    ? input.deviceOptions.find((option) => option.deviceId === input.preferredDeviceId) ?? null
    : null;
  if (!input.routeDeviceExplicit && preferred) return preferred;
  if (input.routeDevice) return input.routeDevice;
  return preferred ?? input.deviceOptions[0] ?? null;
}

export const DEFAULT_NEW_SESSION_DRAFT: NewSessionDraft = {
  agentKind: 'claude-code',
  workspaceKind: 'project',
  workingDir: '',
  model: '',
  providerId: null,
  effort: 'medium',
  permissionMode: 'auto',
  fastMode: false,
  firstMessage: '',
};

export function defaultPermissionModeForNewSessionAgent(_agentKind: NewSessionAgentKind): string {
  return 'auto';
}

export function withAgentDefaults(
  draft: NewSessionDraft,
  agentKind: NewSessionAgentKind,
): NewSessionDraft {
  if (draft.agentKind === agentKind) return draft;
  return {
    ...draft,
    agentKind,
    model: '',
    permissionMode: defaultPermissionModeForNewSessionAgent(agentKind),
    providerId: null,
    fastMode: agentKind === 'claude-code' ? false : draft.fastMode,
  };
}

export function validateNewSessionDraft(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): string | null {
  if (draft.workspaceKind === 'project' && !draft.workingDir.trim()) {
    return i18n.t('session.new.enterProjectPath');
  }
  if (!(draft.modelGroup?.id?.trim() || draft.pluginEngine?.model?.trim() || draft.model.trim())) {
    return i18n.t('session.new.enterModel');
  }
  if (content.failedAttachmentName !== undefined) {
    return i18n.t('composer.attachments.retryUpload', { name: content.failedAttachmentName });
  }
  if (!hasFirstMessagePayload(draft, content)) return i18n.t('session.new.enterFirstMessageOrAttachment');
  return null;
}

export function isNewSessionDraftMissingPayloadOnly(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): boolean {
  if (draft.workspaceKind === 'project' && !draft.workingDir.trim()) return false;
  if (!(draft.modelGroup?.id?.trim() || draft.pluginEngine?.model?.trim() || draft.model.trim())) return false;
  return !hasFirstMessagePayload(draft, content);
}

export function summarizeNewSessionDraft(
  draft: NewSessionDraft,
  content: NewSessionDraftContentState = {},
): NewSessionDraftSummary {
  const validationMessage = validateNewSessionDraft(draft, content);
  const agentLabel = draft.pluginEngine
    ? i18n.t('models.pluginEngines.genericName')
    : draft.agentKind === 'codex' ? 'Codex' : draft.agentKind === 'pi' ? 'Pi' : 'Claude';
  const rawModel = draft.modelGroup?.id?.trim()
    ? (draft.modelGroup.name?.trim() || draft.modelGroup.id.trim())
    : draft.pluginEngine ? draft.pluginEngine.model.trim() : draft.model.trim();
  const model = !draft.modelGroup?.id?.trim() && draft.pluginEngine && rawModel === 'default'
    ? i18n.t('models.pluginEngines.defaultModel')
    : rawModel || i18n.t('session.new.noModelSelected');
  const effort = (draft.modelGroup?.id?.trim()
    ? (draft.modelGroup.effort ?? '')
    : draft.pluginEngine ? (draft.pluginEngine.effort ?? '') : draft.effort).trim();
  const fastLabel = draft.modelGroup?.id?.trim() || draft.pluginEngine
    ? null
    : draft.fastMode === 'ultrafast'
      ? i18n.t('models.options.speed.ultrafast')
      : draft.fastMode ? 'Fast' : null;
  const workspaceLabel = draft.workspaceKind === 'dialogue'
    ? i18n.t('session.new.workspaceDialogue')
    : i18n.t('session.new.workspaceProject');
  const trimmedWorkingDir = draft.workingDir.trim();
  const extraDirs = normalizeExtraDirs(draft.extraDirs);
  return {
    agentLabel,
    canCreate: validationMessage === null,
    runtimeLabel: [agentLabel, model, effort || null, fastLabel].filter(Boolean).join(' · '),
    scopeLabel: draft.workspaceKind === 'dialogue'
      ? i18n.t('session.new.assignedDialogueDir')
      : trimmedWorkingDir
        ? [projectTitle(trimmedWorkingDir), extraDirs.length > 0 ? i18n.t('session.new.extraDirsSuffix', { num: extraDirs.length }) : null].filter(Boolean).join(' · ')
        : i18n.t('session.new.noProjectPath'),
    validationMessage,
    workspaceLabel,
  };
}

export function buildNewSessionCreatePreview(
  draft: NewSessionDraft,
  deviceName: string,
  content: NewSessionDraftContentState = {},
): NewSessionCreatePreview {
  const summary = summarizeNewSessionDraft(draft, content);
  const message = draft.firstMessage.trim();
  const attachmentCount = normalizeAttachmentCount(content.attachmentCount);
  const target = draft.workspaceKind === 'dialogue'
    ? i18n.t('session.new.dialogueWorkspace')
    : draft.workingDir.trim() || i18n.t('session.new.noProjectPath');
  const details = [
    i18n.t('session.new.previewDevice', { name: deviceName || i18n.t('session.new.unknownDevice') }),
    i18n.t('session.new.previewLocation', { target }),
    i18n.t('session.new.previewRuntime', { runtime: summary.runtimeLabel }),
    message
      ? i18n.t('session.new.previewFirstMessage', { preview: clipPreview(message, 64) })
      : attachmentCount > 0
        ? i18n.t('session.new.previewFirstAttachmentOnly')
        : i18n.t('session.new.previewFirstEmpty'),
    ...(attachmentCount > 0 ? [i18n.t('session.new.previewAttachments', { num: attachmentCount })] : []),
  ];
  return {
    title: summary.canCreate ? i18n.t('session.new.previewReadyTitle') : i18n.t('session.new.previewNotReadyTitle'),
    subtitle: summary.validationMessage ?? i18n.t('session.new.previewReadySubtitle'),
    details,
  };
}

export function parseExtraDirsInput(value: string): string[] {
  return normalizeExtraDirs(value.split(/[\n,]/));
}

export function filterRemoteDirectoryEntries(
  entries: readonly RemoteDirectoryEntry[],
  showHiddenDirectories: boolean,
): readonly RemoteDirectoryEntry[] {
  if (showHiddenDirectories) return entries;
  return entries.filter((entry) => !entry.name.startsWith('.'));
}

export function normalizeRemoteDirectoryDrives(value: unknown): RemoteDirectoryDrive[] {
  if (!Array.isArray(value)) return [];
  const drives: RemoteDirectoryDrive[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { name, path, current } = item as Record<string, unknown>;
    if (typeof path !== 'string' || !path || seen.has(path)) continue;
    seen.add(path);
    drives.push({ name: typeof name === 'string' && name ? name : path, path, current: current === true });
  }
  return drives.length > 1 ? drives : [];
}

export function isCurrentRemoteBrowseRequest(
  request: { seq: number; deviceId: string },
  current: { seq: number; deviceId: string },
): boolean {
  return Boolean(request.deviceId)
    && request.deviceId === current.deviceId
    && request.seq === current.seq;
}

const REMOTE_BROWSE_DRIVE_RETRY_LIMIT = 3;

export function shouldRetryRemoteBrowseDrives(drivesPending: unknown, attempt: number): boolean {
  return drivesPending === true && attempt >= 0 && attempt < REMOTE_BROWSE_DRIVE_RETRY_LIMIT;
}

export function buildRecentWorkspaceOptions(
  sessions: readonly RemoteSession[],
  deviceId?: string,
  limit = 6,
  projectAliases?: ProjectAliasDisplayIndex,
): RecentWorkspaceOption[] {
  const byPath = new Map<string, RecentWorkspaceOption>();
  const membersByPath = new Map<string, RemoteSession[]>();
  for (const session of sessions) {
    if (deviceId && session.deviceLinkDeviceId && session.deviceLinkDeviceId !== deviceId) continue;
    if (session.status === 'deleted') continue;
    if (session.workspaceKind !== 'project') continue;
    if (!isTaskListSession(session)) continue;
    const rawWorkingDir = sessionProjectDirectory(session)?.trim();
    if (!rawWorkingDir || isTeammateProjectPath(rawWorkingDir)) continue;
    const workingDir = collapseWorktreeDirForGrouping(rawWorkingDir);
    const pathKey = normalizeProjectOrderPath(workingDir);
    const members = membersByPath.get(pathKey) ?? [];
    members.push(session);
    membersByPath.set(pathKey, members);
    const lastActivityAt = toIsoTimestamp(getSessionListActivityAt(session)) ?? toIsoTimestamp(session.createdAt) ?? '';
    const current = byPath.get(pathKey);
    if (!current) {
      byPath.set(pathKey, {
        workingDir,
        title: projectTitle(workingDir),
        sessionCount: 1,
        lastActivityAt,
      });
      continue;
    }
    current.sessionCount += 1;
    if (lastActivityAt.localeCompare(current.lastActivityAt) > 0) {
      current.lastActivityAt = lastActivityAt;
    }
  }

  for (const [key, workspace] of byPath) {
    workspace.title = resolveProjectAliasForSessions(membersByPath.get(key) ?? [], projectAliases, deviceId)
      ?? workspace.title;
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.workingDir.localeCompare(b.workingDir))
    .slice(0, Math.max(0, limit));
}

export interface RegisteredProjectRow {
  path: string;
  lastUsedAt: string;
}

export function buildNewSessionProjectOptions(input: {
  sessions: readonly RemoteSession[];
  deviceId?: string;
  projectAliases?: ProjectAliasDisplayIndex;
  registered?: readonly RegisteredProjectRow[];
  cached?: readonly RecentWorkspaceOption[];
}): RecentWorkspaceOption[] {
  const sessionOptions = buildRecentWorkspaceOptions(
    input.sessions,
    input.deviceId,
    Number.POSITIVE_INFINITY,
    input.projectAliases,
  );
  const byPath = new Map<string, RecentWorkspaceOption>();
  for (const option of sessionOptions) {
    byPath.set(normalizeProjectOrderPath(option.workingDir), { ...option });
  }
  for (const row of input.registered ?? []) {
    const path = row.path?.trim();
    if (!path) continue;
    if (isTeammateProjectPath(path)) continue;
    const lastActivityAt = typeof row.lastUsedAt === 'string' ? row.lastUsedAt : '';
    const key = normalizeProjectOrderPath(path);
    const current = byPath.get(key);
    if (current) {
      if (lastActivityAt > current.lastActivityAt) current.lastActivityAt = lastActivityAt;
      continue;
    }
    byPath.set(key, {
      workingDir: path,
      title: remoteProjectAlias(input.projectAliases, input.deviceId, path) ?? projectTitle(path),
      sessionCount: 0,
      lastActivityAt,
    });
  }
  if (!sessionOptions.length) {
    for (const option of input.cached ?? []) {
      const key = normalizeProjectOrderPath(option.workingDir);
      if (byPath.has(key)) continue;
      byPath.set(key, { ...option });
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.workingDir.localeCompare(b.workingDir));
}

type NewSessionDefaultModel = {
  id: string;
  efforts: readonly string[];
  defaultEffort: string | null;
  newSessionDefault?: readonly ('claude-code' | 'codex' | 'pi')[];
};

function isNewSessionDefaultForAgent(
  model: NewSessionDefaultModel,
  agentKind: NewSessionAgentKind,
): boolean {
  return model.newSessionDefault?.includes(agentKind) === true;
}

function isFallbackOnlyDefaultProvider(provider: ProviderView | null | undefined): boolean {
  if (!provider) return false;
  return provider.auth ? providerCatalogId(provider) === 'xai' : provider.id === 'xai';
}

function pickPreferredDefaultModelRow(
  modelRows: readonly ProviderModelRow[],
  agentKind?: NewSessionAgentKind,
): ProviderModelRow | undefined {
  if (modelRows.length === 0) return undefined;
  const preferredRows = modelRows.filter((row) => !isFallbackOnlyDefaultProvider(row.provider));
  const pool = preferredRows.length > 0 ? preferredRows : modelRows;
  if (agentKind) {
    const marked = pool.find((row) => isNewSessionDefaultForAgent(row.model, agentKind));
    if (marked) return marked;
  }
  return pool[0];
}

function pickRegionalNewSessionDefault<T extends NewSessionDefaultModel>(
  models: readonly T[],
  agentKind: NewSessionAgentKind,
): T | undefined {
  return models.find((model) => isNewSessionDefaultForAgent(model, agentKind));
}

export function validateModelProviderId(
  modelRows: readonly ProviderModelRow[],
  providerId: string | null | undefined,
  modelId: string,
  catalogReady: boolean,
): string | null {
  if (!providerId) return null;
  if (!catalogReady) return providerId;
  const stillOffered = modelRows.some(
    (row) => row.provider.id === providerId && row.model.id === modelId,
  );
  return stillOffered ? providerId : null;
}

export function resolveRecentModelAndProvider(
  modelRows: readonly ProviderModelRow[],
  recent: { model: string; providerId: string | null },
  agentKind: NewSessionAgentKind,
  catalogReady: boolean,
  providers: readonly ProviderView[],
  visibilityOverrides?: Record<string, boolean> | null,
  options: { preserveExplicitProvider?: boolean } = {},
): { model: string; providerId: string | null } {
  if (!catalogReady || modelNeedsReselection(visibilityOverrides, agentKind, recent.model, recent.providerId)) {
    return { model: recent.model, providerId: recent.providerId };
  }
  if (isCindyAutoModelId(recent.model)) {
    const remembered = recent.providerId ?? (agentKind === 'pi' ? 'xd' : null);
    const relocationProviders = providers.filter((provider) =>
      provider.id === remembered || validateModelProviderId(modelRows, provider.id, recent.model, true),
    );
    const relocated = movedCindyAutoSourceId(relocationProviders, { agent: agentKind, ...recent });
    if (relocated) return { model: recent.model, providerId: relocated };
  }
  if (!recent.providerId) {
    const offerings = modelRows.filter((row) => row.model.id === recent.model);
    if (offerings.length === 1) return { model: recent.model, providerId: offerings[0].provider.id };
    if (offerings.length > 1) {
      const defaultSourceId = effectiveSourceIdForModel(
        offerings.map((row) => row.provider),
        null,
        recent.model,
        agentKind,
      );
      if (defaultSourceId) return { model: recent.model, providerId: defaultSourceId };
    }
    return { model: recent.model, providerId: null };
  }
  const valid = validateModelProviderId(modelRows, recent.providerId, recent.model, true);
  if (valid) return { model: recent.model, providerId: valid };
  if (options.preserveExplicitProvider) return recent;
  const offerings = modelRows.filter((row) => row.model.id === recent.model);
  if (offerings.length === 1) return { model: recent.model, providerId: offerings[0].provider.id };
  if (offerings.length > 1) {
    const defaultSourceId = effectiveSourceIdForModel(
      offerings.map((row) => row.provider),
      null,
      recent.model,
      agentKind,
    );
    if (defaultSourceId) return { model: recent.model, providerId: defaultSourceId };
  }
  const top = pickPreferredDefaultModelRow(modelRows);
  if (top && recent.model.trim() && isFallbackOnlyDefaultProvider(top.provider) && top.provider.id !== recent.providerId) {
    return recent;
  }
  if (top) return { model: top.model.id, providerId: top.provider.id };
  return { model: '', providerId: null };
}

export function assertSubmitModelResolved(resolved: { model: string }, selectedModel: string): void {
  if (resolved.model.trim()) return;
  throw new Error(i18n.t('session.common.modelUnavailableReselect', { model: selectedModel }));
}

export type SubmitGuardCatalog = {
  rows: readonly ProviderModelRow[];
  providers: readonly ProviderView[];
  catalogKnown: boolean;
  genAt: number;
  visibilityOverrides?: Record<string, boolean>;
};

export async function resolveSubmitGuardCatalog(args: {
  deferRefreshToCreation?: boolean;
  cached: () => DeviceProvidersPayload | undefined;
  gen: () => number;
  fetch: () => Promise<DeviceProvidersPayload>;
  buildRows: (payload: DeviceProvidersPayload) => readonly ProviderModelRow[];
}): Promise<SubmitGuardCatalog> {
  const { cached, gen, fetch, buildRows } = args;
  if (args.deferRefreshToCreation) {
    return { rows: [], providers: [], catalogKnown: false, genAt: gen() };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const genAt = gen();
    const hit = cached();
    if (hit) {
      try {
        const fresh = await fetch();
        if (gen() !== genAt) continue;
        return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
      } catch {
        if (gen() !== genAt) continue;
        return { rows: buildRows(hit), providers: hit.providers, catalogKnown: true, genAt,
          ...(hit.modelVisibilityOverrides ? { visibilityOverrides: hit.modelVisibilityOverrides } : {}),
        };
      }
    }
    if (genAt === 0) {
      try {
        const fresh = await fetch();
        if (gen() !== genAt) continue;
        return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
      } catch {
        if (gen() !== genAt) continue;
        return { rows: [], providers: [], catalogKnown: false, genAt };
      }
    }
    try {
      const fresh = await fetch();
      if (gen() !== genAt) continue;
      return { rows: buildRows(fresh), providers: fresh.providers, catalogKnown: true, genAt,
          ...(fresh.modelVisibilityOverrides ? { visibilityOverrides: fresh.modelVisibilityOverrides } : {}),
        };
    } catch {
      if (gen() !== genAt) continue;
      return { rows: [], providers: [], catalogKnown: false, genAt };
    }
  }
  return { rows: [], providers: [], catalogKnown: false, genAt: gen() };
}

export async function resolveStartedDowngradeOrCommit(args: {
  downgrade: () => Promise<boolean>;
  restoreStarted: () => Promise<unknown>;
}): Promise<'downgraded' | 'commit'> {
  const downgraded = await args.downgrade().catch(() => false);
  if (downgraded) return 'downgraded';
  await args.restoreStarted().catch(() => undefined);
  return 'commit';
}

export async function compensatePrecreatedWorktree(args: {
  sessionId: string;
  recoveryKey: string;
  createdAt: number;
  phase: 'reserved' | 'precreated';
  discard: () => Promise<unknown>;
  parseAck: (value: unknown) => { discarded: true } | null;
  forget: () => Promise<void>;
  release: (() => void) | null;
}): Promise<'discarded' | 'retained'> {
  if (args.phase === 'precreated') {
    try {
      if (!args.parseAck(await args.discard())) return 'retained';
      await args.forget();
      args.release?.();
      return 'discarded';
    } catch {
      return 'retained';
    }
  }
  await args.forget();
  args.release?.();
  return 'discarded';
}

export function reconcileEffortAfterFallback(
  modelRows: readonly ProviderModelRow[],
  next: { model: string; providerId: string | null },
  baseEffort: string,
): string {
  const sectionModel = findSectionModelRow(modelRows, next.model, next.providerId)?.model;
  return sectionModel ? reconcileEffortForModel(sectionModel, baseEffort) : '';
}

function findSectionModelRow(
  modelRows: readonly ProviderModelRow[],
  modelId: string,
  providerId: string | null,
): ProviderModelRow | undefined {
  if (providerId) {
    const exact = modelRows.find((row) => row.provider.id === providerId && row.model.id === modelId);
    if (exact) return exact;
  }
  return modelRows.find((row) => row.model.id === modelId);
}

export function isHostDraftDefaultsReady(defaults: unknown): boolean {
  return !!defaults && typeof defaults === 'object'
    && Object.prototype.hasOwnProperty.call(defaults, 'worktreeEnabled');
}

const CUSTOM_MODEL_GROUP_ID_MAX_LEN = 64;

export function isExpandedModelGroupId(id: string): boolean {
  return id.startsWith('src:');
}

export function sanitizeCustomModelGroupId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id || id.length > CUSTOM_MODEL_GROUP_ID_MAX_LEN || id.startsWith('src:') || id.startsWith('auto:')) {
    return null;
  }
  return id;
}

export function sanitizeDraftModelGroupId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id || id.length > CUSTOM_MODEL_GROUP_ID_MAX_LEN || id.startsWith('auto:')) {
    return null;
  }
  return id;
}

export function hostDraftModelGroupFromDefaults(
  defaults: unknown,
): { type: 'route'; id: string } | null | undefined {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(defaults, 'selectedModelGroup')) return undefined;
  const raw = (defaults as { selectedModelGroup?: unknown }).selectedModelGroup;
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as { type?: unknown; id?: unknown; deviceId?: unknown };
  if (item.type !== 'route' || (item.deviceId !== undefined && item.deviceId !== null)) return undefined;
  const id = sanitizeDraftModelGroupId(item.id);
  return id ? { type: 'route', id } : undefined;
}

export function hostDraftRuntimeFromDefaults(
  defaults: unknown,
  agentKind: NewSessionAgentKind,
): NewSessionRuntime | null {
  if (!defaults || typeof defaults !== 'object') return null;
  const value = defaults as {
    model?: unknown;
    effort?: unknown;
    providerId?: unknown;
    modelChosenByUser?: unknown;
  };
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!model) return null;
  const providerId = typeof value.providerId === 'string' && value.providerId ? value.providerId : null;
  if (value.modelChosenByUser === false && providerId === null) return null;
  const effort = typeof value.effort === 'string' ? value.effort.trim() : '';
  return { agentKind, model, effort, providerId };
}

export type RememberedEffortLookup = (
  agentKind: NewSessionAgentKind,
  providerId: string | null,
  model: string,
) => string | undefined;

function preferRememberedEffort(
  model: { efforts: readonly string[] } | undefined,
  remembered: string | undefined,
  fallback: string,
): string {
  if (!remembered || !model) return remembered ?? fallback;
  return model.efforts.includes(remembered) ? remembered : fallback;
}

export function pickAgentDefaultRuntime(args: {
  agentKind: NewSessionAgentKind;
  hostRuntime: NewSessionRuntime | null;
  modelRows: readonly ProviderModelRow[];
  providers: readonly ProviderView[];
  currentEffort: string;
  catalogReady: boolean;
  visibilityOverrides?: Record<string, boolean> | null;
  flatModels?: readonly MobileModelOption[];
  getRememberedEffort?: RememberedEffortLookup;
}): NewSessionRuntime {
  const { agentKind, modelRows, currentEffort, catalogReady } = args;
  let flatModel: MobileModelOption | undefined;
  const recent = args.hostRuntime?.agentKind === agentKind ? args.hostRuntime : null;
  const baseEffort = recent?.effort ?? currentEffort;
  let model: string;
  let providerId: string | null;
  if (recent?.model) {
    ({ model, providerId } = resolveRecentModelAndProvider(
      modelRows,
      { model: recent.model, providerId: recent.providerId },
      agentKind,
      catalogReady,
      args.providers,
      args.visibilityOverrides,
    ));
  } else if (catalogReady && modelRows[0]) {
    const chosenRow = pickPreferredDefaultModelRow(modelRows, agentKind)!;
    model = chosenRow.model.id;
    providerId = chosenRow.provider.id;
  } else if (args.flatModels?.length) {
    flatModel = pickRegionalNewSessionDefault(args.flatModels, agentKind) ?? args.flatModels[0];
    model = flatModel.id;
    providerId = null;
  } else {
    model = '';
    providerId = null;
  }
  const sectionModel = catalogReady ? findSectionModelRow(modelRows, model, providerId)?.model : undefined;
  if (!sectionModel && !flatModel && model) {
    flatModel = args.flatModels?.find((option) => option.id === model);
  }
  const rememberedEffort = model ? args.getRememberedEffort?.(agentKind, providerId, model) : undefined;
  const effort = sectionModel
    ? reconcileEffortForModel(sectionModel, preferRememberedEffort(sectionModel, rememberedEffort, baseEffort))
    : flatModel
      ? reconcileEffortForModel(flatModel, preferRememberedEffort(flatModel, rememberedEffort, baseEffort))
      : catalogReady && !modelNeedsReselection(args.visibilityOverrides, agentKind, model, providerId)
        ? ''
        : (rememberedEffort ?? baseEffort);
  return { agentKind, model, effort, providerId };
}

export function isNewSessionRuntimePending(input: {
  settled: boolean;
  userTouched: boolean;
  remoteAgentPicked: boolean;
  selectedDeviceId: string;
  catalogReady: boolean;
  catalogFailed: boolean;
  modelRowCount: number;
}): boolean {
  if (input.settled || input.userTouched || input.remoteAgentPicked) return false;
  if (!input.selectedDeviceId) return false;
  if (input.catalogFailed) return false;
  return !(input.catalogReady && input.modelRowCount === 0);
}

export function pluginEngineCatalogueReady(input: {
  controlledDeviceId: string | null | undefined;
  selectedDeviceId: string | null | undefined;
  selection: { providerId: string; deviceId?: string | null } | null | undefined;
  providerCatalogueReady: boolean;
  catalogueSettled: boolean;
}): boolean {
  if (!input.selection || input.controlledDeviceId !== input.selectedDeviceId) return false;
  if (isBoundByokRoute(input.selection.providerId)) return input.providerCatalogueReady;
  return input.catalogueSettled;
}

export function resolveRecoveredPluginEngineState(input: {
  recoveryPending: boolean | undefined;
  controlledDeviceId: string | null | undefined;
  selectedDeviceId: string | null | undefined;
  engineAvailable: boolean;
  routeAvailable?: boolean;
  catalogueSettled: boolean;
}): 'idle' | 'ready' | 'pending' | 'unavailable' {
  if (input.recoveryPending !== true) return 'idle';
  if (!input.controlledDeviceId || input.controlledDeviceId !== input.selectedDeviceId) return 'idle';
  const selectable = input.engineAvailable || input.routeAvailable === true;
  return selectable && input.catalogueSettled ? 'ready' : input.catalogueSettled ? 'unavailable' : 'pending';
}

export function isStoredAgentRestorePending(input: {
  storedAgentKind: NewSessionAgentKind | null | undefined;
  appliedStoredAgentKind: NewSessionAgentKind | null;
  expectedDeviceId: string;
  selectedDeviceId: string;
}): boolean {
  if (!input.storedAgentKind) return false;
  if (input.appliedStoredAgentKind === input.storedAgentKind) return false;
  return !input.expectedDeviceId || input.selectedDeviceId === input.expectedDeviceId;
}

export interface StoredAgentRestoreState {
  agentKind: NewSessionAgentKind;
  phase: 'agent' | 'done';
}

export function nextStoredAgentRestoreStep(input: {
  storedAgentKind: NewSessionAgentKind;
  restored: StoredAgentRestoreState | null;
  modelReady: boolean;
}): 'full' | 'agent' | 'model' | null {
  const restored = input.restored?.agentKind === input.storedAgentKind ? input.restored : null;
  if (restored?.phase === 'done') return null;
  if (restored?.phase === 'agent') return input.modelReady ? 'model' : null;
  return input.modelReady ? 'full' : 'agent';
}

export function canResolveStoredAgentRuntime(input: {
  deviceId: string;
  hostDefaultsSettled: boolean;
  hostRuntime: NewSessionRuntime | null;
  catalogReady: boolean;
  providersUnsupported: boolean;
}): boolean {
  if (!input.deviceId) return true;
  if (!input.hostDefaultsSettled) return false;
  if (input.catalogReady || input.providersUnsupported) return true;
  return input.hostRuntime !== null;
}

export function resolveNewSessionAutoDefault(input: {
  userTouched: boolean;
  appliedDeviceId: string | null;
  selectedDeviceId: string;
  hostDefaultsSettled: boolean;
  hostRuntime: NewSessionRuntime | null;
  modelRows: readonly ProviderModelRow[];
  providers: readonly ProviderView[];
  rowsAgentKind: NewSessionAgentKind;
  catalogReady: boolean;
  visibilityOverrides?: Record<string, boolean> | null;
  providersUnsupported?: boolean;
  availableModels?: readonly MobileModelOption[];
  currentEffort: string;
  getRememberedEffort?: RememberedEffortLookup;
}): { patch: Partial<NewSessionDraft>; appliedDeviceId: string; source: 'host-default' | 'catalog-default' } | null {
  const {
    userTouched,
    appliedDeviceId,
    selectedDeviceId,
    hostDefaultsSettled,
    modelRows,
    rowsAgentKind,
    catalogReady,
    providersUnsupported = false,
    availableModels = [],
    currentEffort,
  } = input;
  if (userTouched) return null;
  if (!selectedDeviceId) return null;
  if (appliedDeviceId === selectedDeviceId) return null;
  if (!hostDefaultsSettled) return null;
  const recent = input.hostRuntime?.agentKind === rowsAgentKind ? input.hostRuntime : null;
  if (recent) {
    const { model, providerId } = resolveRecentModelAndProvider(
      modelRows,
      { model: recent.model, providerId: recent.providerId },
      rowsAgentKind,
      catalogReady,
      input.providers,
      input.visibilityOverrides,
    );
    const sectionModel = findSectionModelRow(modelRows, model, providerId)?.model;
    const flatModel = sectionModel
      ? undefined
      : input.availableModels?.find((option) => option.id === model);
    const capabilityModel = sectionModel ?? flatModel;
    const rememberedEffort = input.getRememberedEffort?.(rowsAgentKind, providerId, model);
    const fallbackEffort = recent.effort || currentEffort;
    return {
      appliedDeviceId: selectedDeviceId,
      source: 'host-default',
      patch: {
        model,
        effort: capabilityModel
          ? reconcileEffortForModel(capabilityModel, preferRememberedEffort(capabilityModel, rememberedEffort, fallbackEffort))
          : (rememberedEffort ?? fallbackEffort),
        providerId,
      },
    };
  }
  if (!catalogReady && !providersUnsupported) return null;
  const providerRow = pickPreferredDefaultModelRow(modelRows, rowsAgentKind);
  const flatDefault = providerRow
    ? undefined
    : providersUnsupported ? pickRegionalNewSessionDefault(availableModels, rowsAgentKind) : undefined;
  const defaultModel = providerRow?.model ?? flatDefault;
  if (!defaultModel) return null;
  const providerId = providerRow ? providerRow.provider.id : null;
  const rememberedEffort = input.getRememberedEffort?.(rowsAgentKind, providerId, defaultModel.id);
  return {
    appliedDeviceId: selectedDeviceId,
    source: 'catalog-default',
    patch: {
      model: defaultModel.id,
      effort: reconcileEffortForModel(defaultModel, preferRememberedEffort(defaultModel, rememberedEffort, currentEffort)),
      providerId,
    },
  };
}

export function pickInitialNewSessionWorkspace(
  currentWorkingDir: string,
  recentWorkspaces: readonly RecentWorkspaceOption[],
  rememberedWorkingDir?: string | null,
): string | null {
  if (currentWorkingDir.trim()) return null;
  if (rememberedWorkingDir?.trim()) return rememberedWorkingDir;
  return recentWorkspaces[0]?.workingDir ?? null;
}

export function resolveInitialNewSessionWorkspaceKind(input: {
  deviceId: string;
  preferences: Pick<NewSessionStoredPreferences, 'workspaceKind' | 'workspaceKindByDevice'> | null;
  workspaceKindOverrides?: Record<string, NewSessionWorkspaceKind>;
}): NewSessionWorkspaceKind | null {
  const deviceId = input.deviceId.trim();
  if (deviceId) {
    const deviceKind =
      input.workspaceKindOverrides?.[deviceId]
      ?? input.preferences?.workspaceKindByDevice?.[deviceId]
      ?? null;
    if (deviceKind) return deviceKind;
  }
  return input.preferences?.workspaceKind ?? null;
}

export function resolveWorkspaceForDeviceSwitch(input: {
  currentWorkspaceKind: NewSessionWorkspaceKind;
  targetDeviceId: string;
  preferences: Pick<NewSessionStoredPreferences, 'workingDirByDevice' | 'workspaceKindByDevice'> | null;
  workingDirOverrides?: Record<string, string>;
  workspaceKindOverrides?: Record<string, NewSessionWorkspaceKind>;
}): { workspaceKind: NewSessionWorkspaceKind; workingDir: string } {
  const rememberedKind =
    input.workspaceKindOverrides?.[input.targetDeviceId]
    ?? input.preferences?.workspaceKindByDevice?.[input.targetDeviceId]
    ?? null;
  const rememberedDir =
    input.workingDirOverrides?.[input.targetDeviceId]
    ?? input.preferences?.workingDirByDevice?.[input.targetDeviceId]
    ?? null;
  if (rememberedKind === 'dialogue') {
    return { workspaceKind: 'dialogue', workingDir: '' };
  }
  if (rememberedDir?.trim()) {
    return { workspaceKind: 'project', workingDir: rememberedDir };
  }
  if (rememberedKind === 'project') {
    return { workspaceKind: 'project', workingDir: '' };
  }
  return {
    workspaceKind: input.currentWorkspaceKind,
    workingDir: '',
  };
}

export function buildRemoteCreateSessionOptions(draft: NewSessionDraft, projectDir?: string): CreateSessionOptions {
  const extraDirs = normalizeExtraDirs(draft.extraDirs);
  const effort = draft.effort.trim();
  const providerId = draft.providerId?.trim();
  const engine = draft.pluginEngine;
  const base = engine ? {
    agentKind: 'acp' as const,
    workspaceKind: draft.workspaceKind,
    model: engine.model || 'default',
    permissionMode: engine.permissionMode,
    fastMode: false,
    effort: engine.effort,
    providerId: engine.providerId,
    ...(engine.agentDeviceId ? { agentDeviceId: engine.agentDeviceId } : {}),
  } : {
    agentKind: draft.agentKind,
    workspaceKind: draft.workspaceKind,
    model: draft.model.trim(),
    permissionMode: draft.permissionMode,
    fastMode: draft.fastMode,
    ...(effort ? { effort } : {}),
    ...(providerId ? { providerId } : {}),
    ...(draft.agentDeviceId ? { agentDeviceId: draft.agentDeviceId } : {}),
  };
  if (draft.workspaceKind === 'dialogue') return base;
  return {
    ...base,
    workingDir: draft.workingDir.trim(),
    ...(projectDir ? { projectDir } : {}),
    ...(extraDirs.length > 0 && !engine ? { extraDirs } : {}),
  };
}

export function normalizeCreateSessionResult(value: unknown): CreateSessionResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const sessionId = record.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const candidate = record.session && typeof record.session === 'object' && !Array.isArray(record.session)
    ? record.session as RemoteSession
    : null;
  const session = candidate
    && candidate.id === sessionId
    && typeof candidate.workingDir === 'string'
    && candidate.workingDir.length > 0
    && candidate.workingDir === record.workDir
    ? candidate
    : undefined;
  return {
    sessionId,
    ...(session ? { session } : {}),
    agentKind: readString(record.agentKind),
    workDir: readString(record.workDir),
    capabilities: record.capabilities,
    usedProjectContext: record.usedProjectContext === true,
  };
}

export function sessionFromCreateResult(
  result: CreateSessionResult,
  fallback: Pick<NewSessionDraft, 'agentKind' | 'workspaceKind' | 'model' | 'effort' | 'permissionMode' | 'fastMode' | 'workingDir' | 'providerId' | 'agentDeviceId' | 'pluginEngine'> & {
    firstMessage?: string;
    attachments?: readonly { name?: string; originalName?: string; path?: string; category?: string }[];
  },
  now = new Date(),
): RemoteSession {
  const iso = now.toISOString();
  const first = fallback.attachments?.[0];
  const engine = fallback.pluginEngine ?? null;
  const resolvedAgentDeviceId = engine ? (engine.agentDeviceId ?? fallback.agentDeviceId ?? null) : (fallback.agentDeviceId ?? null);
  const optimisticTitle = deriveOptimisticSessionTitle({
    text: fallback.firstMessage,
    fileNames: (fallback.attachments ?? [])
      .filter((file) => !file.path?.startsWith('clipboard://'))
      .map((file) => file.originalName || file.name || '')
      .filter(Boolean),
    imageLabel: i18n.t('session.common.photo'),
    fileLabel: i18n.t('session.common.file'),
    firstFileIsImage: first?.category === 'image',
  });
  return {
    id: result.sessionId,
    userId: '',
    title: optimisticTitle || DEFAULT_DRAFT_SESSION_TITLE,
    workingDir: result.workDir ?? fallback.workingDir,
    workspaceKind: fallback.workspaceKind,
    model: engine ? (engine.model || 'default') : fallback.model,
    effort: engine ? engine.effort : fallback.effort,
    permissionMode: engine ? engine.permissionMode : fallback.permissionMode,
    fastMode: engine ? false : fallback.fastMode,
    status: 'active',
    agentKind: engine || result.agentKind === 'acp'
      ? 'acp'
      : fallback.agentKind === 'claude-code' ? 'cc' : fallback.agentKind,
    userSendAt: iso,
    createdAt: iso,
    updatedAt: iso,
    providerId: engine ? engine.providerId : (fallback.providerId ?? null),
    ...(resolvedAgentDeviceId ? { agentDeviceId: resolvedAgentDeviceId } : {}),
    _count: { messages: 0 },
  };
}

export function normalizeExtraDirs(value: readonly string[] | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readNewSessionDeviceOptionsParam(value: unknown): NewSessionDeviceOption[] {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      const deviceId = readString(record.deviceId)?.trim() ?? '';
      if (!deviceId) return [];
      const name = deviceDisplayName(deviceId, readString(record.name));
      return [{ deviceId, name }];
    });
  } catch {
    return [];
  }
}

function normalizeNewSessionDeviceOptions(
  options: readonly NewSessionDeviceOption[],
): NewSessionDeviceOption[] {
  const result: NewSessionDeviceOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    const deviceId = option.deviceId.trim();
    if (!deviceId || seen.has(deviceId)) continue;
    seen.add(deviceId);
    result.push({ deviceId, name: deviceDisplayName(deviceId, option.name) });
  }
  return result;
}

function projectTitle(workingDir: string): string {
  const trimmed = stripTrailingPathSeparators(workingDir);
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir;
}

function clipPreview(value: string, maxLength: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}...` : compact;
}

function hasFirstMessagePayload(
  draft: Pick<NewSessionDraft, 'firstMessage'>,
  content: NewSessionDraftContentState,
): boolean {
  return draft.firstMessage.trim().length > 0 || normalizeAttachmentCount(content.attachmentCount) > 0;
}

function normalizeAttachmentCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
