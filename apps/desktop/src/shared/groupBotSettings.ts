import type { BotModelRoute } from './botModelChain.js';
import type { ModelGroupsConfig } from './modelGroups.js';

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

export function groupBotModelRouteOverrideOf(route: BotModelRoute): GroupBotModelRouteOverride {
  return {
    agentKind: route.harness === 'claude' ? 'claude-code' : route.harness,
    model: route.model,
    providerId: route.providerId ?? null,
    effort: route.effort || null,
    ...(route.fastMode ? { fastMode: true } : {}),
    agentDeviceId: route.agentDeviceId ?? null,
    modelGroup: route.modelGroup ?? null,
  };
}

export interface GroupBotSettings {
  projectMode: GroupBotProjectMode;
  projectDir: string | null;
  modelRoute: GroupBotModelRouteOverride | null;
  systemPrompt: string;
  allowGuestMemory: boolean;
  whoCanAsk: GroupBotWhoCanAsk;
  trustedMemberIds: string[];
  guestPermission: GroupBotGuestPermission;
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

export interface GroupBotProfileFallback {
  agentKind: GroupBotModelAgentKind;
  model: string;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: boolean;
  modelGroup?: string | null;
}

export function extractGroupBotProfileFallback(capabilities: unknown): GroupBotProfileFallback | undefined {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return undefined;
  const caps = capabilities as Record<string, unknown>;
  const primary = Array.isArray(caps.modelChain) && caps.modelChain[0] && typeof caps.modelChain[0] === 'object' && !Array.isArray(caps.modelChain[0])
    ? (caps.modelChain[0] as Record<string, unknown>)
    : null;
  const source = primary ?? caps;
  const harness = source.harness;
  const agentKind: GroupBotModelAgentKind = harness === 'codex' || harness === 'pi' || harness === 'acp' ? harness : 'claude-code';
  return {
    agentKind,
    model: typeof source.model === 'string' ? source.model : '',
    providerId: typeof source.providerId === 'string' ? source.providerId : null,
    agentDeviceId: typeof source.agentDeviceId === 'string' ? source.agentDeviceId : null,
    effort: typeof source.effort === 'string' ? source.effort : null,
    ...(typeof source.fastMode === 'boolean' ? { fastMode: source.fastMode } : {}),
    ...(typeof source.modelGroup === 'string' && source.modelGroup.trim() ? { modelGroup: source.modelGroup.trim() } : {}),
  };
}

export interface GroupBotSettingsView {
  settings: GroupBotSettings;
  runtime: GroupBotRuntimeState;
  effectiveProjectDir: string | null;
  availableProjects: GroupBotProjectOption[];
  botProfile?: GroupBotProfileFallback;
  modelGroups?: ModelGroupsConfig;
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

export type GroupBotServerAccess = 'none' | 'chat' | 'tools';

export type GroupBotEffectiveLevel =
  | 'owner-full'
  | 'disabled'
  | 'paused'
  | 'ignored'
  | 'chat-only'
  | 'server-tools-local-chat'
  | 'read-only-project'
  | 'read-only-fallback-chat'
  | 'auto'
  | 'same-as-owner';

export type GroupBotDegradedReason =
  | 'guests-paused'
  | 'server-tools-local-chat'
  | 'read-only-no-project';

export interface GroupBotEffectivePermissions {
  owner: {
    level: 'owner-full';
    crossSession: true;
  };
  trustedMembers: {
    mode: GroupBotWhoCanAsk;
    count: number;
    level: GroupBotEffectiveLevel;
    crossSession: false;
    memoryRead: boolean;
  };
  otherMembers: {
    level: GroupBotEffectiveLevel;
    crossSession: false;
    memoryRead: boolean;
  };
  ownCompanions: {
    level: 'owner-full';
    crossSession: true;
  };
  otherBotsAndAssistant: {
    otherBotsLevel: GroupBotEffectiveLevel;
    assistantHandoffRestricted: true;
    crossSession: false;
  };
  degradedReason: GroupBotDegradedReason | null;
}

export function deriveGroupBotEffectivePermissions(input: {
  serverAccess: GroupBotServerAccess;
  settings: GroupBotSettings;
  runtime: GroupBotRuntimeState;
  effectiveProjectDir: string | null;
}): GroupBotEffectivePermissions {
  const { serverAccess, settings, runtime, effectiveProjectDir } = input;
  const guestsPaused = settings.idleGuestLimitEnabled
    && (runtime.guestPaused || runtime.consecutiveGuestReplies >= settings.idleGuestLimitMax);
  const allowedGuestLevel: GroupBotEffectiveLevel = serverAccess === 'none'
    ? 'disabled'
    : guestsPaused
      ? 'paused'
      : serverAccess === 'chat'
        ? 'chat-only'
        : settings.guestPermission === 'chat'
          ? 'server-tools-local-chat'
          : settings.guestPermission === 'read-only-project'
            ? (effectiveProjectDir ? 'read-only-project' : 'read-only-fallback-chat')
            : settings.guestPermission === 'auto'
              ? 'auto'
              : 'same-as-owner';
  const memoryActive = allowedGuestLevel !== 'disabled' && allowedGuestLevel !== 'paused' && settings.allowGuestMemory;
  const nonTrustedLevel: GroupBotEffectiveLevel = serverAccess === 'none'
    ? 'disabled'
    : settings.whoCanAsk === 'trusted'
      ? 'ignored'
      : allowedGuestLevel;
  const degradedReason: GroupBotDegradedReason | null = serverAccess !== 'none' && guestsPaused
    ? 'guests-paused'
    : serverAccess === 'tools' && settings.guestPermission === 'chat'
      ? 'server-tools-local-chat'
      : serverAccess === 'tools' && settings.guestPermission === 'read-only-project' && !effectiveProjectDir
        ? 'read-only-no-project'
        : null;
  return {
    owner: {
      level: 'owner-full',
      crossSession: true,
    },
    trustedMembers: {
      mode: settings.whoCanAsk,
      count: settings.trustedMemberIds.length,
      level: allowedGuestLevel,
      crossSession: false,
      memoryRead: memoryActive,
    },
    otherMembers: {
      level: nonTrustedLevel,
      crossSession: false,
      memoryRead: settings.whoCanAsk === 'all' && memoryActive,
    },
    ownCompanions: {
      level: 'owner-full',
      crossSession: true,
    },
    otherBotsAndAssistant: {
      otherBotsLevel: nonTrustedLevel,
      assistantHandoffRestricted: true,
      crossSession: false,
    },
    degradedReason,
  };
}
