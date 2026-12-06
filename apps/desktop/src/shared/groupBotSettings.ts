import type { BotModelRoute } from './botModelChain.js';

/**
 * Per-group × companion local execution settings (host-local, never shared chat state).
 * Mirrors the WeChat plugin's per-group controls (project, model, system prompt,
 * guest memory, who can ask, guest permission tier, idle guest reply limit) for
 * Cindy group chat companions owned on this computer.
 */

export type GroupBotProjectMode = 'follow' | 'project' | 'none';
export type GroupBotWhoCanAsk = 'all' | 'trusted';
export type GroupBotGuestPermission = 'chat' | 'read-only-project' | 'auto' | 'same-as-owner';
export type GroupBotModelAgentKind = 'claude-code' | 'codex' | 'pi' | 'acp';

export interface GroupBotModelRouteOverride {
  agentKind: GroupBotModelAgentKind;
  model: string;
  providerId?: string | null;
  effort?: string | null;
  fastMode?: boolean;
  modelGroup?: string | null;
  agentDeviceId?: string | null;
}

export function groupBotModelRoute(override: GroupBotModelRouteOverride): BotModelRoute {
  return {
    harness: override.agentKind === 'claude-code' ? 'claude' : override.agentKind,
    model: override.model,
    providerId: override.providerId ?? null,
    effort: override.effort ?? '',
    fastMode: override.fastMode ?? false,
    ...(override.agentDeviceId ? { agentDeviceId: override.agentDeviceId } : {}),
    ...(override.modelGroup ? { modelGroup: override.modelGroup } : {}),
  };
}

export interface GroupBotSettings {
  /** Project binding for this companion in this group: follow group/companion default, pick a specific project, or none. */
  projectMode: GroupBotProjectMode;
  projectDir: string | null;
  /** Optional model override for this companion in this group; null = follow companion's own model chain. */
  modelRoute: GroupBotModelRouteOverride | null;
  /** Additional group-scoped system instructions layered on top of the companion's SOUL.md. */
  systemPrompt: string;
  /** Allow non-owner group members' turns to read this companion's own core memory (read-only; never exposes USER.md). */
  allowGuestMemory: boolean;
  /** Who besides the owner can ask this companion in the group. */
  whoCanAsk: GroupBotWhoCanAsk;
  /** Allowed group member actorIds when whoCanAsk === 'trusted'. */
  trustedMemberIds: string[];
  /** Capability/permission ceiling for non-owner group members when guest access is enabled. */
  guestPermission: GroupBotGuestPermission;
  /** Pause replying to guests after N consecutive guest replies without an owner message. */
  idleGuestLimitEnabled: boolean;
  idleGuestLimitMax: number;
}

export interface GroupBotRuntimeState {
  consecutiveGuestReplies: number;
  guestPaused: boolean;
  lastOwnerSeq: string | null;
}

export interface GroupBotSettingsEntry {
  settings: GroupBotSettings;
  runtime: GroupBotRuntimeState;
}

export interface GroupBotProjectOption {
  path: string;
  name: string;
}

export interface GroupBotSettingsView {
  settings: GroupBotSettings;
  runtime: GroupBotRuntimeState;
  effectiveProjectDir: string | null;
  availableProjects: GroupBotProjectOption[];
}

export type GroupBotSettingsPatch = Partial<GroupBotSettings>;

export const GROUP_BOT_IDLE_LIMIT_DEFAULT = 5;
export const GROUP_BOT_IDLE_LIMIT_MIN = 1;
export const GROUP_BOT_IDLE_LIMIT_MAX = 50;
export const GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS = 8_000;

export const DEFAULT_GROUP_BOT_SETTINGS: Readonly<GroupBotSettings> = Object.freeze({
  projectMode: 'follow',
  projectDir: null,
  modelRoute: null,
  systemPrompt: '',
  allowGuestMemory: false,
  whoCanAsk: 'all',
  trustedMemberIds: [],
  guestPermission: 'chat',
  idleGuestLimitEnabled: false,
  idleGuestLimitMax: GROUP_BOT_IDLE_LIMIT_DEFAULT,
});

export const DEFAULT_GROUP_BOT_RUNTIME_STATE: Readonly<GroupBotRuntimeState> = Object.freeze({
  consecutiveGuestReplies: 0,
  guestPaused: false,
  lastOwnerSeq: null,
});

export function normalizeGroupBotSettings(raw?: Partial<GroupBotSettings> | null): GroupBotSettings {
  const projectMode: GroupBotProjectMode =
    raw?.projectMode === 'project' || raw?.projectMode === 'none' ? raw.projectMode : 'follow';
  const projectDir = projectMode === 'project' && typeof raw?.projectDir === 'string' && raw.projectDir.trim()
    ? raw.projectDir.trim()
    : null;
  const rawRoute = raw?.modelRoute;
  const modelRoute: GroupBotModelRouteOverride | null = rawRoute
    && (rawRoute.agentKind === 'claude-code' || rawRoute.agentKind === 'codex' || rawRoute.agentKind === 'pi' || rawRoute.agentKind === 'acp')
    && typeof rawRoute.model === 'string' && rawRoute.model.trim()
    ? {
        agentKind: rawRoute.agentKind,
        model: rawRoute.model.trim(),
        ...(typeof rawRoute.providerId === 'string' && rawRoute.providerId.trim() ? { providerId: rawRoute.providerId.trim() } : { providerId: null }),
        ...(typeof rawRoute.effort === 'string' && rawRoute.effort.trim() ? { effort: rawRoute.effort.trim() } : { effort: null }),
        ...(typeof rawRoute.agentDeviceId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(rawRoute.agentDeviceId) ? { agentDeviceId: rawRoute.agentDeviceId } : {}),
        ...(typeof rawRoute.fastMode === 'boolean' ? { fastMode: rawRoute.fastMode } : {}),
        ...(typeof rawRoute.modelGroup === 'string' && rawRoute.modelGroup.trim() ? { modelGroup: rawRoute.modelGroup.trim() } : { modelGroup: null }),
      }
    : null;
  const systemPrompt = typeof raw?.systemPrompt === 'string'
    ? raw.systemPrompt.slice(0, GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS)
    : '';
  const allowGuestMemory = raw?.allowGuestMemory === true;
  const whoCanAsk: GroupBotWhoCanAsk = raw?.whoCanAsk === 'trusted' ? 'trusted' : 'all';
  const trustedMemberIds = Array.isArray(raw?.trustedMemberIds)
    ? [...new Set(raw.trustedMemberIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim()))]
    : [];
  const guestPermission: GroupBotGuestPermission =
    raw?.guestPermission === 'read-only-project'
      || raw?.guestPermission === 'auto'
      || raw?.guestPermission === 'same-as-owner'
      ? raw.guestPermission
      : 'chat';
  const idleGuestLimitEnabled = raw?.idleGuestLimitEnabled === true;
  const parsedMax = typeof raw?.idleGuestLimitMax === 'number' && Number.isFinite(raw.idleGuestLimitMax)
    ? Math.trunc(raw.idleGuestLimitMax)
    : GROUP_BOT_IDLE_LIMIT_DEFAULT;
  const idleGuestLimitMax = Math.min(GROUP_BOT_IDLE_LIMIT_MAX, Math.max(GROUP_BOT_IDLE_LIMIT_MIN, parsedMax));
  return {
    projectMode: projectMode === 'project' && !projectDir ? 'follow' : projectMode,
    projectDir,
    modelRoute,
    systemPrompt,
    allowGuestMemory,
    whoCanAsk,
    trustedMemberIds,
    guestPermission,
    idleGuestLimitEnabled,
    idleGuestLimitMax,
  };
}

export function normalizeGroupBotRuntimeState(raw?: Partial<GroupBotRuntimeState> | null): GroupBotRuntimeState {
  const replies = typeof raw?.consecutiveGuestReplies === 'number' && Number.isFinite(raw.consecutiveGuestReplies)
    ? Math.max(0, Math.trunc(raw.consecutiveGuestReplies))
    : 0;
  const guestPaused = raw?.guestPaused === true;
  const lastOwnerSeq = typeof raw?.lastOwnerSeq === 'string' && /^\d+$/.test(raw.lastOwnerSeq)
    ? raw.lastOwnerSeq
    : null;
  return { consecutiveGuestReplies: replies, guestPaused, lastOwnerSeq };
}

export function groupBotGuestPolicyCode(permission: GroupBotGuestPermission): 'ro' | 'auto' | 'full' | undefined {
  if (permission === 'read-only-project') return 'ro';
  if (permission === 'auto') return 'auto';
  if (permission === 'same-as-owner') return 'full';
  return undefined;
}

export function groupBotNeedsServerToolsGrant(permission: GroupBotGuestPermission): boolean {
  return permission !== 'chat';
}
