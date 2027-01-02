import {
  BOT_SETTINGS_CAPABILITY_FIELDS,
  BOT_SETTINGS_PATCH_FIELDS,
  BOT_SETTINGS_RETIRED_CAPABILITY_FIELDS,
  type BotSettingsOp,
} from '../../../shared/botRemoteSettings.js';
import {
  BOT_IM_CHANNELS,
  isBotImGroupChatId,
  type BotImAdoptablePersonalBotsPayload,
  type BotImChannel,
  type BotImConnectionAddResult,
  type BotImConnectionGroupsPayload,
  type BotImDiscordChannelsPayload,
  type BotImConnectionLanesPayload,
  type BotImConnectionListPayload,
} from '../../../shared/botImConnection.js';
import { normalizeBotModelChain, parseRemoteBotModelChain, type BotModelRoute } from '../../../shared/botModelChain.js';
import type { ModelGroupsConfig } from '../../../shared/modelGroups.js';
import type { BotLifecycleActionRequest } from '../../../shared/botLifecycle.js';
import type { BotMemoryDeleteInput, BotMemoryUpdateInput } from '../../../shared/botMemory.js';
import type { BotCoreSkill, BotSkillDetail, BotSkillSaveInput, BotSkillListItem } from '../../../shared/botSkill.js';
import type { GroupBotSettingsEntry, GroupBotSettingsPatch, GroupBotSettingsView } from '../../../shared/groupBotSettings.js';
import { groupBotGroupIdSchema, groupBotSettingsPatchSchema } from '../../maker-ipc/groupBotSettingsStore.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { BotSettingsCall, BotSettingsOpHandler } from './botRemoteSettingsHost.js';

export interface BotGroupSettingsOpsDeps {
  list(groupId: string, assertCurrent: () => void): Promise<Record<string, GroupBotSettingsEntry>>;
  get(groupId: string, botId: string, assertCurrent: () => void): Promise<GroupBotSettingsView>;
  set(groupId: string, botId: string, patch: GroupBotSettingsPatch, assertCurrent: () => void): Promise<GroupBotSettingsView>;
  resumeGuests(groupId: string, botId: string, assertCurrent: () => void): Promise<GroupBotSettingsView>;
}

type Kind = 'skill' | 'mcp' | 'toolset';
export interface BotCapabilityCatalogEntry {
  id: string;
  name: string;
  description: string;
  available: boolean;
  joined: boolean;
}

export interface BotSettingsOpsDeps {
  projectRepository?(botId: string, retry: boolean, assertCurrent: () => void): Promise<unknown>;
  readProfile(botId: string): Promise<unknown>;
  updateProfile(input: Record<string, unknown>): Promise<unknown>;
  setAvatar(botId: string, avatarImageBase64: string): Promise<unknown>;
  retryInvitation(botId: string): Promise<unknown>;
  lifecycle(request: BotLifecycleActionRequest, guard: () => Promise<void>): Promise<unknown>;
  defaultModelChain(): Promise<BotModelRoute[]>;
  defaultModelGroups?(): ModelGroupsConfig;
  fillModelGroups(chain: readonly BotModelRoute[]): Promise<BotModelRoute[]>;
  setDefaultModelChain(chain: BotModelRoute[], assertCurrent: () => void): Promise<BotModelRoute[]>;
  memory: {
    list(botId: string, query?: string): Promise<unknown>;
    read(botId: string, filename: string): Promise<unknown>;
    update(input: BotMemoryUpdateInput): Promise<unknown>;
    delete(input: BotMemoryDeleteInput): Promise<void>;
  };
  canonicalSessionId(botId: string): Promise<string | null>;
  capabilities(callerSessionId: string, kind: Kind): Promise<BotCapabilityCatalogEntry[]>;
  personalSkills(botId: string, options?: { forConfigSync?: boolean }): Promise<BotSkillListItem[]>;
  skills: {
    core(): BotCoreSkill;
    read(botId: string, slug: string): Promise<BotSkillDetail | null>;
    save(botId: string, input: BotSkillSaveInput): Promise<void>;
    setEnabled(botId: string, slug: string, enabled: boolean): Promise<void>;
    delete(botId: string, slug: string): Promise<void>;
  };
  searchHistory(botId: string, query: string, limit: number): Promise<unknown>;
  channels: {
    im: {
      list(): Promise<BotImConnectionListPayload>;
      remove(id: string): Promise<BotImConnectionListPayload>;
      listGroups(id: string): Promise<BotImConnectionGroupsPayload>;
      setGroupActivation(id: string, chatId: string, mode: 'mention' | 'always'): Promise<BotImConnectionGroupsPayload>;
      listDiscordChannels(id: string): Promise<BotImDiscordChannelsPayload>;
      setDiscordChannelAccess(id: string, access: unknown): Promise<BotImDiscordChannelsPayload>;
      listLanes(id: string): Promise<BotImConnectionLanesPayload>;
      resetLane(id: string, sessionId: string): Promise<BotImConnectionLanesPayload>;
      listAdoptable(): Promise<BotImAdoptablePersonalBotsPayload>;
      adopt(input: { botId: string; channel: BotImChannel }): Promise<BotImConnectionAddResult>;
    };
    wechat(): Promise<{
      getState(): unknown;
      getChannelSettings(): unknown;
      setCompanion(botId: string | null): Promise<unknown>;
      unbind(): Promise<unknown>;
      cancelAuthorization(): Promise<unknown>;
    } | null>;
    x: {
      summary(): Promise<{ available: boolean; visible?: boolean; enabled: boolean; connected: boolean; companionBotId: string | null }>;
      setCompanion(botId: string | null, expectedBotId: string | null): Promise<unknown>;
    };
  };
  voice: {
    models(): unknown;
    voices(selection: unknown): Promise<unknown>;
    preference(botId: string): Promise<unknown>;
    setPreference(botId: string, selection: unknown, sentencePlayback: unknown): Promise<unknown>;
  };
  groupSettings?: BotGroupSettingsOpsDeps;
}

const fail = (message = 'Invalid settings arguments'): never => throwIpcError('INVALID_PARAMS', message);
const FOLLOW_UP_OFF = { schedulerBotId: null, isCustomized: false, defaults: { schedulerBotId: null } } as const;
const FOLLOW_UP_REMOVED = 'Follow-up is no longer available for buddies';
const record = (value: unknown, name: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : fail(`${name} must be an object`);
const text = (value: unknown, name: string, max: number, allowEmpty = false): string =>
  typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0) ? value : fail(`${name} is invalid`);
const keysWithin = (value: Record<string, unknown>, allowed: readonly string[], name: string) => {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(`${name} has an unsupported field`);
};
const botOf = (call: BotSettingsCall): string => call.botId ?? fail('Buddy required');

export function projectBotSettingsProfile(raw: unknown): Record<string, unknown> {
  const { homeDir: _homeDir, lastMessagePreview: _preview, lastMessageAt: _at, lastMessageRole: _role, unreadCount: _unread, sessions, ...profile } =
    record(raw, 'profile') as Record<string, unknown> & { sessions?: unknown };
  return {
    ...profile,
    sessions: (Array.isArray(sessions) ? sessions : []).flatMap(item => {
      const session = item as Record<string, unknown>;
      if (!session || typeof session.id !== 'string' || session.role === 'group' || session.role === 'channel') return [];
      return [{ id: session.id, title: session.title, kind: session.kind, updatedAt: session.updatedAt, status: session.status, role: session.role,
        ...(session.threadRoot ? { threadRoot: session.threadRoot } : {}) }];
    }),
  };
}

export function readBotSettingsPatch(value: unknown, allowEmpty = false): Record<string, unknown> {
  const patch = record(value, 'patch');
  keysWithin(patch, BOT_SETTINGS_PATCH_FIELDS, 'patch');
  if (patch.capabilities !== undefined) {
    const capabilities = { ...record(patch.capabilities, 'capabilities') };
    for (const field of BOT_SETTINGS_RETIRED_CAPABILITY_FIELDS) delete capabilities[field];
    if (Object.keys(capabilities).length) patch.capabilities = capabilities;
    else delete patch.capabilities;
    keysWithin(capabilities, BOT_SETTINGS_CAPABILITY_FIELDS, 'capabilities');
    const location = capabilities.agentDeviceId;
    if (location !== undefined && location !== null
      && (typeof location !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(location))) {
      fail('Invalid model execution location');
    }
  }
  if (patch.capabilityBaseline !== undefined) record(patch.capabilityBaseline, 'capabilityBaseline');
  if (!allowEmpty && !Object.keys(patch).length) fail('patch is empty');
  return patch;
}

async function materializeProfileModelGroup(deps: BotSettingsOpsDeps, patch: Record<string, unknown>) {
  const capabilities = patch.capabilities as Record<string, unknown> | undefined;
  if (!capabilities || capabilities.modelChainOverride === null) return patch;
  const chain = normalizeBotModelChain(capabilities.modelChainOverride ?? capabilities.modelChain);
  if (!chain.some((route) => route.modelGroup)) return patch;
  const modelChain = await deps.fillModelGroups(chain);
  const primary = modelChain[0];
  if (!primary) return patch;
  const { model, providerId, effort, fastMode } = primary;
  return { ...patch, capabilities: {
    ...capabilities,
    modelChain,
    ...(Array.isArray(capabilities.modelChainOverride) ? { modelChainOverride: modelChain } : {}),
    ...(capabilities.modelOverride != null ? { modelOverride: { model, providerId, effort, fastMode } } : {}),
  } };
}

const ACTIONS = new Set(['resume', 'restart', 'delete']);
const LANE_SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

async function ownConnection(deps: BotSettingsOpsDeps, call: BotSettingsCall): Promise<string> {
  const id = text(call.args.id, 'id', 200);
  const own = (await deps.channels.im.list()).connections.some((connection) => connection.id === id && connection.botId === botOf(call));
  return own ? id : throwIpcError('NOT_FOUND', 'Connection unavailable');
}
const onlyThisTeammate = (deps: BotSettingsOpsDeps, payload: BotImConnectionListPayload, call: BotSettingsCall): BotImConnectionListPayload =>
  ({ connections: payload.connections.filter((connection) => connection.botId === botOf(call)
    && (connection.channel !== 'imessage' || (Array.isArray(call.args.supportedChannels) && call.args.supportedChannels.includes('imessage')))) });

const wechatSettings = (settings: unknown) => {
  const { syncDesktopReplies: _syncDesktopReplies, longTaskProcessingNotice: _longTaskProcessingNotice, ...rest } = record(settings, 'settings');
  return { ...rest, workingDir: null };
};
async function wechatOf(deps: BotSettingsOpsDeps) {
  return (await deps.channels.wechat()) ?? throwIpcError('PRECONDITION_FAILED', 'WeChat is unavailable');
}

const voiceCall = async <T>(run: () => T | Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch {
    return throwIpcError('PRECONDITION_FAILED', 'Voice conversation is unavailable.');
  }
};

const routinesRemoved = async (): Promise<never> =>
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Routines are no longer available for buddies; use project automations');
const KINDS: readonly Kind[] = ['skill', 'mcp', 'toolset'];

export function createBotImDiscoveryOps(listAdoptable: BotSettingsOpsDeps['channels']['im']['listAdoptable']) {
  return { 'channels.im.listAdoptable': async () => listAdoptable() };
}

function parseGroupIdArg(raw: unknown): string {
  const parsed = groupBotGroupIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : fail('groupId is invalid');
}

export function createBotGroupSettingsOps(
  groupSettings: BotGroupSettingsOpsDeps,
): Partial<Record<BotSettingsOp, BotSettingsOpHandler>> {
  return {
    'groupSettings.list': async call => groupSettings.list(parseGroupIdArg(call.args.groupId), call.assertCurrent),
    'groupSettings.get': async call => groupSettings.get(parseGroupIdArg(call.args.groupId), botOf(call), call.assertCurrent),
    'groupSettings.set': async call => {
      const botId = botOf(call);
      const groupId = parseGroupIdArg(call.args.groupId);
      const parsedPatch = groupBotSettingsPatchSchema.safeParse(call.args.patch);
      if (!parsedPatch.success) return fail('patch is invalid');
      return groupSettings.set(groupId, botId, parsedPatch.data, call.assertCurrent);
    },
    'groupSettings.resumeGuests': async call =>
      groupSettings.resumeGuests(parseGroupIdArg(call.args.groupId), botOf(call), call.assertCurrent),
  };
}

export function createBotRemoteSettingsOps(deps: BotSettingsOpsDeps): Partial<Record<BotSettingsOp, BotSettingsOpHandler>> {
  return {
    ...(deps.groupSettings ? createBotGroupSettingsOps(deps.groupSettings) : {}),
    ...(deps.projectRepository ? {
      'project.repository': (call: BotSettingsCall) => deps.projectRepository!(botOf(call), false, call.assertCurrent),
      'project.retryRepository': (call: BotSettingsCall) => deps.projectRepository!(botOf(call), true, call.assertCurrent),
    } : {}),
    'profile.get': async call => ({ profile: projectBotSettingsProfile(await deps.readProfile(botOf(call))) }),
    'profile.update': async call => {
      const botId = botOf(call);
      const patch = await materializeProfileModelGroup(deps, readBotSettingsPatch(call.args.patch));
      call.assertCurrent();
      return { profile: projectBotSettingsProfile(await deps.updateProfile({ id: botId, ...patch })) };
    },
    'profile.acceptModelSelection': async call => {
      const patch = readBotSettingsPatch(call.args.patch, true);
      const version = call.args.expectedVersion;
      if (!Number.isSafeInteger(version) || (version as number) < 1) fail('Invalid profile version');
      const resolved = await materializeProfileModelGroup(deps, patch);
      call.assertCurrent();
      return { profile: projectBotSettingsProfile(await deps.updateProfile({
        id: botOf(call), ...resolved, acceptSavedModelSelectionVersion: version,
      })) };
    },
    'profile.chooseAvatar': async call => ({
      profile: projectBotSettingsProfile(await deps.setAvatar(botOf(call), text(call.args.avatarImageBase64, 'avatarImageBase64', 80_000))),
    }),
    'profile.retryInvitation': async call => {
      await deps.retryInvitation(botOf(call));
      return { profile: projectBotSettingsProfile(await deps.readProfile(botOf(call))) };
    },
    'lifecycle.run': async call => {
      const botId = botOf(call);
      const action = text(call.args.action, 'action', 16);
      if (!ACTIONS.has(action)) fail('Unknown lifecycle action');
      const confirmName = call.args.confirmName === undefined ? undefined : text(call.args.confirmName, 'confirmName', 200);
      const keepLocalProject = typeof call.args.keepLocalProject === 'boolean' ? call.args.keepLocalProject : undefined;
      const worktreeDisposition = call.args.worktreeDisposition === 'retain' || call.args.worktreeDisposition === 'recycle' ? call.args.worktreeDisposition : undefined;
      const keepTaskHistory = typeof call.args.keepTaskHistory === 'boolean' ? call.args.keepTaskHistory : undefined;
      return deps.lifecycle({ botId, action: action as BotLifecycleActionRequest['action'], confirmName, keepLocalProject, worktreeDisposition, keepTaskHistory },
        async () => call.assertCurrent());
    },
    'lifecycle.deleteKeepLocalProject': async () => {
      fail('Use lifecycle.run');
    },
    'models.default': async () => {
      let modelGroups: ModelGroupsConfig | undefined;
      try { modelGroups = deps.defaultModelGroups?.(); } catch { modelGroups = undefined; }
      return { modelChain: await deps.defaultModelChain(), ...(modelGroups?.routes.length ? { modelGroups } : {}) };
    },
    'models.setDefault': async call => {
      let raw = call.args.modelChain;
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { fail('modelChain is invalid'); }
      }
      const chain = parseRemoteBotModelChain(raw);
      if (!chain) fail('modelChain is invalid');
      return { modelChain: await deps.setDefaultModelChain(chain!, () => call.assertCurrent()) };
    },
    'memory.list': async call => deps.memory.list(botOf(call), call.args.query === undefined ? '' : text(call.args.query, 'query', 200, true)),
    'memory.read': async call => deps.memory.read(botOf(call), text(call.args.filename, 'filename', 256)),
    'memory.update': async call => deps.memory.update({
      botId: botOf(call),
      filename: text(call.args.filename, 'filename', 256),
      title: text(call.args.title, 'title', 1_000, true),
      body: text(call.args.body, 'body', 40_000, true),
      expectedUpdatedAt: text(call.args.expectedUpdatedAt, 'expectedUpdatedAt', 64),
    }),
    'memory.delete': async call => {
      await deps.memory.delete({ botId: botOf(call), filename: text(call.args.filename, 'filename', 256), expectedUpdatedAt: text(call.args.expectedUpdatedAt, 'expectedUpdatedAt', 64) });
      return null;
    },
    'capabilities.catalog': async call => {
      if (call.args.forConfigSync !== undefined && typeof call.args.forConfigSync !== 'boolean') fail('forConfigSync must be a boolean');
      const forConfigSync = call.args.forConfigSync === true;
      const botId = botOf(call);
      const callerSessionId = await deps.canonicalSessionId(botId);
      call.assertCurrent();
      if (!callerSessionId) throwIpcError('PRECONDITION_FAILED', 'Missing canonical task');
      const personal = forConfigSync ? await deps.personalSkills(botId, { forConfigSync: true }) : await deps.personalSkills(botId);
      const entries = await Promise.all(KINDS.map(async kind => [kind, await deps.capabilities(callerSessionId, kind)] as const));
      return { personal, entries: Object.fromEntries(entries), ...(forConfigSync ? { personalComplete: !personal.some(skill => skill.unreadable) } : {}) };
    },
    'skills.core': async call => {
      botOf(call);
      return deps.skills.core();
    },
    'skills.read': async call => deps.skills.read(botOf(call), text(call.args.slug, 'slug', 128)),
    'skills.save': async call => {
      await deps.skills.save(botOf(call), {
        slug: text(call.args.slug, 'slug', 128),
        name: text(call.args.name, 'name', 64),
        description: text(call.args.description, 'description', 280),
        body: text(call.args.body, 'body', 64 * 1024),
        ...(call.args.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: text(call.args.expectedUpdatedAt, 'expectedUpdatedAt', 64, true) }),
      });
      return null;
    },
    'skills.setEnabled': async call => {
      if (typeof call.args.enabled !== 'boolean') fail('enabled must be a boolean');
      await deps.skills.setEnabled(botOf(call), text(call.args.slug, 'slug', 128), call.args.enabled as boolean);
      return null;
    },
    'skills.delete': async call => {
      await deps.skills.delete(botOf(call), text(call.args.slug, 'slug', 128));
      return null;
    },
    'autonomy.get': async () => FOLLOW_UP_OFF,
    'autonomy.set': async () => throwIpcError('UNSUPPORTED_CAPABILITY', FOLLOW_UP_REMOVED),
    'autonomy.reset': async () => throwIpcError('UNSUPPORTED_CAPABILITY', FOLLOW_UP_REMOVED),
    'routines.list': routinesRemoved,
    'routines.sources': routinesRemoved,
    'routines.history': routinesRemoved,
    'routines.save': routinesRemoved,
    'routines.saveWithModel': routinesRemoved,
    'routines.saveWithSessionMode': routinesRemoved,
    'routines.deliveryTargets': routinesRemoved,
    'routines.saveWithDelivery': routinesRemoved,
    'routines.runNow': routinesRemoved,
    'routines.remove': routinesRemoved,
    'voice.models': () => voiceCall(() => deps.voice.models()),
    'voice.voices': call => voiceCall(() => deps.voice.voices(call.args.selection)),
    'voice.preference': call => voiceCall(() => deps.voice.preference(botOf(call))),
    'voice.setPreference': call => voiceCall(() => deps.voice.setPreference(
      botOf(call),
      'selection' in call.args ? call.args.selection : undefined,
      'sentencePlayback' in call.args ? call.args.sentencePlayback : undefined,
    )),
    'channels.im.list': async call => onlyThisTeammate(deps, await deps.channels.im.list(), call),
    'channels.im.remove': async call => onlyThisTeammate(deps, await deps.channels.im.remove(await ownConnection(deps, call)), call),
    'channels.im.listGroups': async call => deps.channels.im.listGroups(await ownConnection(deps, call)),
    'channels.im.setGroupActivation': async call => {
      const id = await ownConnection(deps, call);
      if (!isBotImGroupChatId(call.args.chatId)) fail('chatId is invalid');
      return deps.channels.im.setGroupActivation(id, call.args.chatId as string, call.args.mode === 'always' ? 'always' : 'mention');
    },
    'channels.im.listDiscordChannels': async call => deps.channels.im.listDiscordChannels(await ownConnection(deps, call)),
    'channels.im.setDiscordChannelAccess': async call => {
      const id = await ownConnection(deps, call);
      return deps.channels.im.setDiscordChannelAccess(id, record(call.args.access, 'access'));
    },
    'channels.im.listLanes': async call => deps.channels.im.listLanes(await ownConnection(deps, call)),
    'channels.im.resetLane': async call => {
      const id = await ownConnection(deps, call);
      if (typeof call.args.sessionId !== 'string' || !LANE_SESSION_ID.test(call.args.sessionId)) fail('sessionId is invalid');
      return deps.channels.im.resetLane(id, call.args.sessionId as string);
    },
    ...createBotImDiscoveryOps(() => deps.channels.im.listAdoptable()),
    'channels.im.adopt': async call => {
      const channel = BOT_IM_CHANNELS.find((item) => item === call.args.channel) ?? fail('channel is invalid');
      const result = await deps.channels.im.adopt({ botId: botOf(call), channel });
      return { ...onlyThisTeammate(deps, result, call), connection: result.connection };
    },
    'channels.wechat.get': async call => {
      botOf(call);
      const wechat = await wechatOf(deps);
      return { state: wechat.getState(), channelSettings: wechatSettings(wechat.getChannelSettings()) };
    },
    'channels.wechat.setCompanion': async call => {
      const botId = botOf(call);
      const wechat = await wechatOf(deps);
      if (call.args.assign !== true && (wechat.getChannelSettings() as { companionBotId?: string | null }).companionBotId !== botId)
        throwIpcError('PRECONDITION_FAILED', 'WeChat is assigned to another buddy');
      return { channelSettings: wechatSettings(await wechat.setCompanion(call.args.assign === true ? botId : null)) };
    },
    'channels.wechat.unbind': async call => {
      const wechat = await wechatOf(deps);
      if ((wechat.getChannelSettings() as { companionBotId?: string | null }).companionBotId !== botOf(call))
        throwIpcError('PRECONDITION_FAILED', 'WeChat is assigned to another buddy');
      await wechat.unbind();
      return null;
    },
    'channels.wechat.cancelAuthorization': async call => {
      botOf(call);
      await (await wechatOf(deps)).cancelAuthorization();
      return null;
    },
    'channels.x.get': async call => {
      botOf(call);
      return await deps.channels.x.summary();
    },
    'channels.x.setCompanion': async call => {
      const botId = botOf(call);
      const summary = await deps.channels.x.summary();
      const expected = call.args.expectedBotId === null ? null : text(call.args.expectedBotId, 'expectedBotId', 128);
      if (call.args.assign !== true && summary.companionBotId !== botId) throwIpcError('PRECONDITION_FAILED', 'The official X account belongs to another buddy');
      await deps.channels.x.setCompanion(call.args.assign === true ? botId : null, expected);
      return deps.channels.x.summary();
    },
    'history.search': async call => {
      const limit = typeof call.args.limit === 'number' && Number.isFinite(call.args.limit) ? Math.max(1, Math.min(50, Math.floor(call.args.limit))) : 20;
      return deps.searchHistory(botOf(call), text(call.args.query, 'query', 500), limit);
    },
  };
}
