import { toRemoteAvatar } from './remoteBotAvatar';
import { BOT_IM_CHANNELS, type BotImDiscordChannelsPayload } from '../../../shared/botImConnection';
import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { BotMemoryDeleteInput, BotMemoryUpdateInput } from '../../../shared/botMemory';
import { botProfileModelSelectionChanged } from '../../../shared/botModelChain';
import type { ConversationSearchResponse } from '../../../shared/conversationSearch';
import type { BotSkillSummary } from '../../../shared/botSkill';
import type { BotSettingsOp } from '../../../shared/botRemoteSettings';
import { createIpcError } from '../../../shared/ipc-errors';
import { extractIpcError } from '../../utils/ipcError';
import { normalizeDbProfile, type BotProfile, type BotProfileUpdatePatch } from './botStore';
import type { BotCapabilityEntry, BotCapabilityKind, BotModelDefaults, BotSettingsTarget } from './botSettingsTarget';
import { invokeBotSettings, splitProfilePatch } from './remoteBotSettingsClient';
import { useRemoteBots } from './useRemoteBots';
import { prepareRemoteCompanionWallpaperCleanup } from './companionWallpaperKey';

export interface RemoteBotSettingsInput {
  deviceId: string;
  deviceName: string;
  botId: string;
  ops: ReadonlySet<BotSettingsOp>;
  online(): boolean;
}

export function createRemoteProfileStore(deviceId: string, botId: string, acceptsModelSelection = false) {
  let profile: BotProfile | null = null;
  const listeners = new Set<() => void>();
  let writeGeneration = 0;
  let readGeneration = 0;
  let writing = 0;
  let deferredRefresh: PromiseWithResolvers<BotProfile | undefined> | undefined;
  let drainingRefresh = false;
  let confirmedAvatar: BotProfile | null = null;
  const emit = () => listeners.forEach((listener) => listener());
  const publish = (next: BotProfile): BotProfile => {
    if (profile && JSON.stringify(profile) === JSON.stringify(next)) return profile;
    profile = next;
    emit();
    return next;
  };
  const mergeAvatarReceipt = (current: BotProfile, receipt: BotProfile, concurrent = true): BotProfile => {
    const currentVersion = current.currentVersion ?? 0;
    const avatarVersion = receipt.currentVersion ?? 0;
    if (avatarVersion < currentVersion) return current;
    if (avatarVersion > currentVersion || !concurrent) return receipt;
    return { ...current, avatar: receipt.avatar, avatarColor: receipt.avatarColor };
  };
  const adopt = (raw: unknown, avatarBase?: BotProfile | null): BotProfile => {
    const next = normalizeDbProfile((raw as { profile?: unknown } | null)?.profile);
    if (!next) throw createIpcError('INTERNAL', 'Invalid buddy profile');
    if (avatarBase !== undefined) {
      confirmedAvatar = next;
      readGeneration += 1;
      if (profile) return publish(mergeAvatarReceipt(profile, next, profile !== avatarBase));
    }
    return publish(next);
  };
  const preserveAvatar = (next: BotProfile, before: typeof confirmedAvatar): BotProfile =>
    confirmedAvatar && confirmedAvatar !== before ? mergeAvatarReceipt(next, confirmedAvatar) : next;
  const isCurrentRead = (read: number, writes: number) =>
    read === readGeneration && writing === 0 && writes === writeGeneration;
  const readProfile = async (read: number, writes: number) => {
    const raw = await invokeBotSettings(deviceId, 'profile.get', botId);
    if (isCurrentRead(read, writes)) return adopt(raw);
  };
  const drainRefresh = async () => {
    if (drainingRefresh) return;
    drainingRefresh = true;
    try {
      while (deferredRefresh && writing === 0) {
        const pending = deferredRefresh;
        const read = readGeneration;
        const writes = writeGeneration;
        try {
          const refreshed = await readProfile(read, writes);
          if (!isCurrentRead(read, writes)) continue;
          deferredRefresh = undefined;
          pending.resolve(refreshed);
        } catch (error) {
          if (!isCurrentRead(read, writes)) continue;
          deferredRefresh = undefined;
          pending.reject(error);
        }
      }
    } finally {
      drainingRefresh = false;
    }
  };
  return {
    get: () => profile,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh() {
      const read = ++readGeneration;
      if (writing > 0 || deferredRefresh) {
        deferredRefresh ??= Promise.withResolvers<BotProfile | undefined>();
        return deferredRefresh.promise;
      }
      return readProfile(read, writeGeneration);
    },
    async load() {
      const raw = await invokeBotSettings(deviceId, 'profile.get', botId);
      return adopt(raw);
    },
    async update(patch: BotProfileUpdatePatch): Promise<BotProfile> {
      const before = profile;
      if (!before) throw new Error('Bot not found');
      const { avatarUploadToken: _token, capabilityBaseline, acceptModelSelection, ...profilePatch } = patch;
      const acceptSelection = acceptModelSelection && acceptsModelSelection;
      if (acceptModelSelection && !acceptsModelSelection && !botProfileModelSelectionChanged(
        { ...before.capabilities }, { ...before.capabilities, ...profilePatch.capabilities },
      )) throw createIpcError('UNSUPPORTED_CAPABILITY', 'Update the buddy computer to reselect the configured model');
      const generation = ++writeGeneration;
      const avatarAtStart = confirmedAvatar;
      writing += 1;
      const avatarOnly = patch.avatar !== undefined && Object.keys(patch).length === 1;
      if (!avatarOnly) {
        profile = { ...before, ...profilePatch, capabilities: { ...before.capabilities, ...profilePatch.capabilities } };
        emit();
      }
      const body: Record<string, unknown> = {
        ...profilePatch,
        ...(capabilityBaseline ? { capabilityBaseline } : {}),
        ...(profilePatch.avatar !== undefined ? { expectedAvatar: before.avatar } : {}),
      };
      if (Array.isArray(profilePatch.capabilities?.modelChain)) {
        const { agentDeviceId: _locationMirror, ...capabilities } = profilePatch.capabilities;
        body.capabilities = capabilities;
      }
      let saved = 0;
      try {
        let raw: unknown;
        for (const part of splitProfilePatch(body)) {
          raw = acceptSelection && saved === 0
            ? await invokeBotSettings(deviceId, 'profile.acceptModelSelection', botId,
                { patch: part, expectedVersion: before.currentVersion })
            : await invokeBotSettings(deviceId, 'profile.update', botId, { patch: part });
          saved += 1;
        }
        if (avatarOnly) return adopt(raw, before);
        const received = normalizeDbProfile((raw as { profile?: unknown } | null)?.profile);
        if (!received) throw createIpcError('INTERNAL', 'Invalid buddy profile');
        const next = preserveAvatar(received, avatarAtStart);
        if (generation === writeGeneration) {
          profile = next;
          emit();
        }
        return next;
      } catch (error) {
        if (generation === writeGeneration) {
          const avatarAtReread = confirmedAvatar;
          let reread: unknown = null;
          if (saved > 0 || extractIpcError(error)?.code === 'PRECONDITION_FAILED')
            reread = await invokeBotSettings(deviceId, 'profile.get', botId).catch(() => null);
          const received = normalizeDbProfile((reread as { profile?: unknown } | null)?.profile);
          if (generation === writeGeneration) {
            publish(received ? preserveAvatar(received, avatarAtReread) : preserveAvatar(before, avatarAtStart));
          }
        }
        throw error;
      } finally {
        writing -= 1;
        if (writing === 0 && deferredRefresh) void drainRefresh();
      }
    },
    adopt,
  };
}
export type RemoteProfileStore = ReturnType<typeof createRemoteProfileStore>;

const BASELINE_TOOLSETS = ['memory', 'xdt_helper', 'scheduler', 'lsp'];

const CHANNEL_POLL_MS = 5_000;
function pollWhileVisible<T>(read: () => Promise<T>, listener: (value: T) => void): () => void {
  let stopped = false;
  let last: string | undefined;
  const tick = async () => {
    if (stopped || document.hidden) return;
    try {
      const value = await read();
      const key = JSON.stringify(value);
      if (stopped || key === last) return;
      last = key;
      listener(value);
    } catch {
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), CHANNEL_POLL_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
const hostOnly = () => Promise.reject(createIpcError('PRECONDITION_FAILED', 'This is done on the buddy’s computer'));

export function remoteBotSettingsPages(ops: ReadonlySet<BotSettingsOp>): Set<string> {
  const has = (...needed: BotSettingsOp[]) => needed.every((op) => ops.has(op));
  const pages = new Set<string>(['wallpaper']);
  if (has('profile.get', 'profile.update')) {
    pages.add('profile');
    pages.add('personality');
  }
  if (has('memory.list', 'memory.read', 'memory.update', 'memory.delete')) pages.add('memory');
  if (has('models.default', 'profile.update')) pages.add('model');
  if (has('capabilities.catalog')) pages.add('capabilities');
  if (has('history.search')) pages.add('history');
  if (has('voice.models', 'voice.voices', 'voice.preference', 'voice.setPreference')) pages.add('voice');
  if (has('channels.im.list', 'channels.im.remove')) pages.add('channels');
  if (has('project.repository', 'project.retryRepository')) pages.add('advanced');
  return pages;
}

export function createRemoteBotSettingsTarget(input: RemoteBotSettingsInput) {
  const { deviceId, botId } = input;
  const profiles = createRemoteProfileStore(deviceId, botId, input.ops.has('profile.acceptModelSelection'));
  const call = <T>(op: BotSettingsOp, args?: Record<string, unknown>) => invokeBotSettings<T>(deviceId, op, botId, args);

  let defaults: BotModelDefaults = { modelChain: [] };
  const defaultsListeners = new Set<() => void>();
  let defaultsKey = JSON.stringify(defaults);
  let defaultsRead = 0;
  const loadModelDefaults = async () => {
    if (!input.ops.has('models.default')) return;
    const read = ++defaultsRead;
    const next = await invokeBotSettings<BotModelDefaults>(deviceId, 'models.default', null);
    if (read !== defaultsRead) return;
    const key = JSON.stringify(next);
    if (key === defaultsKey) return;
    defaultsKey = key;
    defaults = next;
    defaultsListeners.forEach((listener) => listener());
  };

  const call2 = <T>(op: BotSettingsOp, args?: Record<string, unknown>) => invokeBotSettings<T>(deviceId, op, botId,
    op.startsWith('channels.im.') ? { ...args, supportedChannels: [...BOT_IM_CHANNELS] } : args);
  const im: BotSettingsTarget['channels']['im'] = {
    list: () => call2('channels.im.list'),
    add: hostOnly,
    remove: (payload) => call2('channels.im.remove', { id: payload.id }),
    listGroups: (payload) => call2('channels.im.listGroups', { id: payload.id }),
    setGroupActivation: (payload) => call2('channels.im.setGroupActivation', { ...payload }),
    ...(input.ops.has('channels.im.listDiscordChannels') && input.ops.has('channels.im.setDiscordChannelAccess')
      ? {
          listDiscordChannels: (payload: { id: string }) => call2<BotImDiscordChannelsPayload>('channels.im.listDiscordChannels', { id: payload.id }),
          setDiscordChannelAccess: (payload: { id: string; access: unknown }) =>
            call2<BotImDiscordChannelsPayload>('channels.im.setDiscordChannelAccess', { id: payload.id, access: payload.access }),
        }
      : {}),
    listLanes: (payload) => call2('channels.im.listLanes', { id: payload.id }),
    resetLane: (payload) => call2('channels.im.resetLane', { ...payload }),
    listAdoptable: () => invokeBotSettings(deviceId, 'channels.im.listAdoptable', null),
    adopt: (payload) => call2('channels.im.adopt', { channel: payload.channel }),
    feishuRegistrationBegin: hostOnly,
    feishuRegistrationCancel: hostOnly,
    onFeishuRegistrationStatus: () => {
      hostOnly().catch(() => undefined);
      return () => undefined;
    },
    onChanged: (listener) => pollWhileVisible(() => call2<{ connections: unknown[] }>('channels.im.list'), listener as never),
  };
  let wechatRead: { at: number; value: Promise<{ state: WechatBotState; channelSettings: WechatChannelSettingsState }> } | null = null;
  const readWechat = () => {
    if (!wechatRead || Date.now() - wechatRead.at > 1_000) {
      const read: NonNullable<typeof wechatRead> = { at: Date.now(), value: call2('channels.wechat.get') };
      wechatRead = read;
      read.value.catch(() => { if (wechatRead === read) wechatRead = null; });
    }
    return wechatRead.value;
  };
  const wechat: BotSettingsTarget['channels']['wechat'] = {
    getState: async () => (await readWechat()).state,
    getChannelSettings: async () => (await readWechat()).channelSettings,
    authorize: hostOnly,
    chooseWorkingDirectory: hostOnly,
    resetWorkingDirectory: hostOnly,
    async cancelAuthorization() {
      await call2('channels.wechat.cancelAuthorization');
      return { ok: true as const };
    },
    async unbind() {
      await call2('channels.wechat.unbind');
      return { ok: true as const };
    },
    async setCompanion(id) {
      wechatRead = null;
      return (await call2<{ channelSettings: WechatChannelSettingsState }>('channels.wechat.setCompanion', { assign: id !== null })).channelSettings;
    },
    onStateChange: (listener) => pollWhileVisible(async () => (await readWechat()).state, listener),
    onChannelSettingsChange: (listener) => pollWhileVisible(async () => (await readWechat()).channelSettings, listener),
  };
  const catalogWatchers = new Set<() => void>();

  const target: BotSettingsTarget = {
    kind: 'remote',
    deviceId,
    deviceName: input.deviceName,
    get online() {
      return input.online();
    },
    pages: remoteBotSettingsPages(input.ops),
    ...(input.ops.has('project.repository') && input.ops.has('project.retryRepository') ? {
      projectRepository: (botId: string, retry: boolean) => invokeBotSettings<import('../../../shared/botProjectMode').BotProjectRepositoryStatus>(
        deviceId, retry ? 'project.retryRepository' : 'project.repository', botId),
    } : {}),
    profile: {
      update: (_id, patch) => profiles.update(patch),
      async chooseAvatar(_id, avatarImageBase64) {
        if (avatarImageBase64 === undefined) return null;
        const before = profiles.get();
        const raw = await call('profile.chooseAvatar', { avatarImageBase64: await toRemoteAvatar(avatarImageBase64) });
        return profiles.adopt(raw, before);
      },
      async retryInvitation() {
        profiles.adopt(await call('profile.retryInvitation'));
      },
    },
    lifecycle: {
      supportsKeepLocalProject: input.ops.has('lifecycle.deleteKeepLocalProject'),
      async run(request) {
        if (request.action === 'delete' && request.keepLocalProject && !input.ops.has('lifecycle.deleteKeepLocalProject')) {
          throw createIpcError('UNSUPPORTED_CAPABILITY', 'Update the buddy computer to keep local project files when deleting');
        }
        const cleanWallpaper = request.action === 'delete'
          ? prepareRemoteCompanionWallpaperCleanup(deviceId, botId)
          : undefined;
        const result = await call<Awaited<ReturnType<BotSettingsTarget['lifecycle']['run']>>>('lifecycle.run', {
          action: request.action,
          confirmName: request.confirmName,
          keepLocalProject: request.keepLocalProject,
          worktreeDisposition: request.worktreeDisposition,
          keepTaskHistory: request.keepTaskHistory,
        });
        if (result.status === 'deleted') await cleanWallpaper?.();
        else await profiles.refresh();
        return result;
      },
    },
    useModelDefaults() {
      useEffect(() => {
        void loadModelDefaults().catch(() => undefined);
      }, []);
      return useSyncExternalStore(
        (listener) => (defaultsListeners.add(listener), () => void defaultsListeners.delete(listener)),
        () => defaults,
      );
    },
    useHiddenVendors() {
      const { availableVendors, loaded } = useAvailableAgents(deviceId);
      return useMemo<MakerVendor[]>(
        () => (loaded ? (['cc', 'codex', 'pi'] as const).filter((item) => !availableVendors.has(item)) : []),
        [loaded, availableVendors],
      );
    },
    useRoster() {
      const bots = useRemoteBots();
      return useMemo(() => bots.filter((bot) => bot.deviceId === deviceId).map((bot) => ({ id: bot.id, name: bot.name })), [bots]);
    },
    memory: {
      list: (id, query) => invokeBotSettings(deviceId, 'memory.list', id, { query }),
      read: (id, filename) => invokeBotSettings(deviceId, 'memory.read', id, { filename }),
      update: (body) => {
        const { botId: id, ...rest } = body as BotMemoryUpdateInput;
        return invokeBotSettings(deviceId, 'memory.update', id, rest);
      },
      async delete(body) {
        const { botId: id, ...rest } = body as BotMemoryDeleteInput;
        await invokeBotSettings(deviceId, 'memory.delete', id, rest);
      },
    },
    skills: input.ops.has('skills.read') ? {
      core: () => invokeBotSettings(deviceId, 'skills.core', botId),
      read: (id, slug) => invokeBotSettings(deviceId, 'skills.read', id, { slug }),
      save: async (id, skill) => { await invokeBotSettings(deviceId, 'skills.save', id, { ...skill }); },
      setEnabled: async (id, slug, enabled) => { await invokeBotSettings(deviceId, 'skills.setEnabled', id, { slug, enabled }); },
      delete: async (id, slug) => { await invokeBotSettings(deviceId, 'skills.delete', id, { slug }); },
    } : null,
    history: { search: ({ botId: id, query, limit }) => invokeBotSettings<ConversationSearchResponse>(deviceId, 'history.search', id, { query, limit }) },
    capabilities: {
      async load(bot) {
        const result = await invokeBotSettings<{
          personal: BotSkillSummary[];
          entries: Partial<Record<BotCapabilityKind, Array<{ id: string; name: string; description?: string; available: boolean; cindyOfficial?: boolean }>>>;
        }>(deviceId, 'capabilities.catalog', bot.id);
        const entries = (kind: BotCapabilityKind): BotCapabilityEntry[] =>
          (result.entries[kind] ?? []).map(({ id, name, description, available, cindyOfficial }) => ({ id, name, description, available, cindyOfficial }));
        return {
          skill: [
            ...result.personal.map((item) => ({ id: `personal:${item.slug}`, name: item.name, description: item.description || undefined, available: item.enabled !== false, personal: true })),
            ...entries('skill'),
          ],
          mcp: entries('mcp'),
          toolset: entries('toolset').filter((item) => !BASELINE_TOOLSETS.includes(item.id)),
        };
      },
      watch(_bot, refresh) {
        catalogWatchers.add(refresh);
        return () => void catalogWatchers.delete(refresh);
      },
    },
    channels: {
      im: input.ops.has('channels.im.list') ? im : null,
      canEnterCredentials: false,
      wechat: input.ops.has('channels.wechat.get') ? wechat : null,
      x: input.ops.has('channels.x.get')
        ? {
            get: () => call2('channels.x.get'),
            setCompanion: (assign, expectedBotId) => call2('channels.x.setCompanion', { assign, expectedBotId }),
          }
        : null,
    },
    voice: {
      models: () => invokeBotSettings(deviceId, 'voice.models', null),
      voices: (selection) => invokeBotSettings(deviceId, 'voice.voices', null, { selection }),
      preference: (id) => invokeBotSettings(deviceId, 'voice.preference', id),
      setPreference: (id, selection, sentencePlayback) =>
        invokeBotSettings(deviceId, 'voice.setPreference', id, {
          ...(selection !== undefined ? { selection } : {}),
          ...(sentencePlayback !== undefined ? { sentencePlayback } : {}),
        }),
    },
  };

  return {
    target,
    profiles,
    changed() {
      void profiles.refresh().catch(() => undefined);
      if (defaultsListeners.size) void loadModelDefaults().catch(() => undefined);
      catalogWatchers.forEach((refresh) => refresh());
    },
  };
}
export type RemoteBotSettingsHandle = ReturnType<typeof createRemoteBotSettingsTarget>;
