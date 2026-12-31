import { useCallback, useEffect, useRef, useState } from 'react';

import {
  DiscordChannelAccessUnsupportedError,
  type DiscordChannelAccessSource,
} from '@/hooks/useDiscordChannelAccess';

import { BOT_IM_DISCORD_ACCESS_VERSION } from '../../../shared/botImConnection';
import type {
  BotImAdoptablePersonalBotsPayload,
  BotImAdoptPersonalBotInput,
  BotImConnectionAddInput,
  BotImConnectionAddResult,
  BotImConnectionGroupsPayload,
  BotImConnectionLanesPayload,
  BotImConnectionListPayload,
  BotImConnectionRemoveResult,
  BotImGroupActivationMode,
  BotImPluginBindInput,
  FeishuReplySettingInput,
} from '../../../shared/botImConnection';

export type BotImConnectionApi = Window['electronAPI']['botImConnection'] & {
  bindPlugin?: (input: BotImPluginBindInput) => Promise<BotImConnectionListPayload>;
};

export function botImConnectionApi(): BotImConnectionApi | null {
  const api = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI
    ?.botImConnection;
  return api && typeof api.list === 'function' ? api : null;
}

export function useBotImConnections(api: BotImConnectionApi | null = botImConnectionApi(), scope: unknown = null, refreshKey?: unknown): {
  payload: BotImConnectionListPayload | null;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  apply: (next: BotImConnectionListPayload) => void;
} {
  const [payload, setPayload] = useState<BotImConnectionListPayload | null>(null);
  const [loading, setLoading] = useState(() => api !== null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const apiRef = useRef(api);
  const previousScope = useRef(scope);
  const revision = useRef(0);
  apiRef.current = api;
  const apply = useCallback((next: BotImConnectionListPayload) => {
    revision.current += 1;
    setPayload(next);
    setFailed(false);
  }, []);

  useEffect(() => {
    const api = apiRef.current;
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      setPayload(null);
      setFailed(false);
      setLoading(api !== null);
    }
    if (!api) return;
    let cancelled = false;
    const requestedRevision = revision.current;
    const unsubscribe = api.onChanged((next) => {
      if (!cancelled) apply(next);
    });
    void api
      .list()
      .then((next) => {
        if (!cancelled && requestedRevision === revision.current) apply(next);
      })
      .catch(() => {
        if (!cancelled && requestedRevision === revision.current) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [scope, refreshKey, attempt, apply]);

  return { payload, loading, failed: failed && !payload, retry, apply };
}

export function addBotImConnection(api: BotImConnectionApi | null, input: BotImConnectionAddInput): Promise<BotImConnectionAddResult> {
  if (!api) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.add(input);
}

export function botImPluginBindingSupported(api: BotImConnectionApi | null): boolean {
  return typeof api?.bindPlugin === 'function';
}

export function bindBotImPluginConnection(
  api: BotImConnectionApi | null,
  input: Omit<BotImPluginBindInput, 'channel'>,
): Promise<BotImConnectionListPayload> {
  if (!api?.bindPlugin) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.bindPlugin({ channel: 'plugin', ...input });
}

export function removeBotImConnection(api: BotImConnectionApi | null, id: string): Promise<BotImConnectionRemoveResult> {
  if (!api) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.remove({ id });
}

export function botImConnectionGroupsSupported(api: BotImConnectionApi | null = botImConnectionApi()): boolean {
  return !!api && typeof api.listGroups === 'function' && typeof api.setGroupActivation === 'function';
}

export function listBotImConnectionGroups(api: BotImConnectionApi | null, id: string): Promise<BotImConnectionGroupsPayload> {
  if (!api?.listGroups) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.listGroups({ id });
}

export function setBotImConnectionGroupActivation(
  api: BotImConnectionApi | null,
  id: string,
  chatId: string,
  mode: BotImGroupActivationMode,
): Promise<BotImConnectionGroupsPayload> {
  if (!api?.setGroupActivation) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.setGroupActivation({ id, chatId, mode });
}

export function botImConnectionFeishuReplySupported(api: BotImConnectionApi | null): boolean {
  return !!api && typeof api.setFeishuReplySetting === 'function';
}

export function setBotImConnectionFeishuReplySetting(
  api: BotImConnectionApi | null,
  input: FeishuReplySettingInput,
): Promise<BotImConnectionListPayload> {
  if (!api?.setFeishuReplySetting) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.setFeishuReplySetting(input);
}

export function botImConnectionDiscordChannelsSupported(api: BotImConnectionApi | null = botImConnectionApi()): boolean {
  return !!api && typeof api.listDiscordChannels === 'function' && typeof api.setDiscordChannelAccess === 'function';
}

export function discordChannelAccessSourceFor(api: BotImConnectionApi, id: string): DiscordChannelAccessSource {
  return {
    async load() {
      const payload = await api.listDiscordChannels!({ id });
      if (payload.accessVersion !== BOT_IM_DISCORD_ACCESS_VERSION) throw new DiscordChannelAccessUnsupportedError();
      return { guilds: payload.guilds, access: payload.access, online: payload.online };
    },
    async save(access) {
      return (await api.setDiscordChannelAccess!({ id, access })).access;
    },
  };
}

export function botImConnectionLanesSupported(api: BotImConnectionApi | null = botImConnectionApi()): boolean {
  return !!api && typeof api.listLanes === 'function' && typeof api.resetLane === 'function';
}

export function listBotImConnectionLanes(api: BotImConnectionApi | null, id: string): Promise<BotImConnectionLanesPayload> {
  if (!api?.listLanes) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.listLanes({ id });
}

export function resetBotImConnectionLane(api: BotImConnectionApi | null, id: string, sessionId: string): Promise<BotImConnectionLanesPayload> {
  if (!api?.resetLane) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.resetLane({ id, sessionId });
}

export function botImConnectionLaneArchiveSupported(api: BotImConnectionApi | null = botImConnectionApi()): boolean {
  return typeof api?.archiveLane === 'function';
}

export function archiveBotImConnectionLane(api: BotImConnectionApi | null, id: string, sessionId: string): Promise<BotImConnectionLanesPayload> {
  if (!api?.archiveLane) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.archiveLane({ id, sessionId });
}

export function listAdoptablePersonalBots(api: BotImConnectionApi | null): Promise<BotImAdoptablePersonalBotsPayload> {
  if (!api?.listAdoptable) return Promise.resolve({ bots: [] });
  return api.listAdoptable();
}

export function adoptPersonalBot(api: BotImConnectionApi | null, input: BotImAdoptPersonalBotInput): Promise<BotImConnectionAddResult> {
  if (!api?.adopt) return Promise.reject(new Error('botImConnection IPC unavailable'));
  return api.adopt(input);
}

export function maskBotImContextId(value: string): string {
  if (value.length <= 10) return value;
  return `${value.slice(0, 8)}••••${value.slice(-4)}`;
}
