import { useMemo, useSyncExternalStore } from 'react';

import { dbToMakerEngineKind } from '../../../shared/agentKindConversion';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ConversationSearchResponse } from '../../../shared/conversationSearch';

import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useProviders } from '@/hooks/useProviders';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { onPatch } from '@/lib/sessionsBus';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import {
  chooseBotAvatar,
  getEffectiveBotModelChain,
  retryBotInvitation,
  runBotLifecycleAction,
  subscribeBotGlobalModel,
  updateBotProfile,
  useBotProfiles,
} from './botStore';
import { botImConnectionApi } from './botImConnectionClient';
import type { BotCapabilityCatalog, BotCapabilityEntry, BotSettingsTarget } from './botSettingsTarget';

const api = () => window.electronAPI.localDb.bots;
const ALL_PAGES = ['profile', 'personality', 'wallpaper', 'memory', 'projects', 'automations', 'model', 'voice', 'capabilities', 'channels', 'history', 'advanced'] as const;

const CATALOG_PATCH_KEYS = [
  'agentKind', 'model', 'providerId', 'effort', 'fastMode', 'runtimeGeneration',
  'runtimeEffective', 'runtimePending', 'workingDir', 'remoteHostId',
];

async function loadPersonal(botId: string): Promise<BotCapabilityEntry[]> {
  return (await api().listSkills(botId)).map((item) => ({
    id: `personal:${item.slug}`, name: item.name, description: item.description || undefined,
    available: item.enabled !== false, personal: true,
  }));
}

async function loadCatalog(
  bot: { id: string; canonicalSessionId?: string },
  modelChain: BotModelRoute[],
  isCurrent: () => boolean,
): Promise<BotCapabilityCatalog> {
  if (!bot.canonicalSessionId) throw new Error('Missing canonical task');
  const session = await sessionService.get(bot.canonicalSessionId);
  if (!isCurrent()) return {};
  const [personalResult, sharedResult] = await Promise.allSettled([
    loadPersonal(bot.id),
    loadSharedCatalog(bot.id, bot.canonicalSessionId, session, modelChain, isCurrent),
  ]);
  if (!isCurrent()) return {};
  const next: BotCapabilityCatalog = sharedResult.status === 'fulfilled' ? { ...sharedResult.value } : {};
  const sharedSkillsUnknown = next.skill === undefined || next.unconfirmed?.skill === true;
  if (personalResult.status === 'fulfilled') next.skill = [...personalResult.value, ...(next.skill ?? [])];
  else next.personalFailed = true;
  if (sharedSkillsUnknown) next.unconfirmed = { ...next.unconfirmed, skill: true };
  return next;
}

async function loadSharedCatalog(
  botId: string, botSessionId: string, session: Session, modelChain: BotModelRoute[], isCurrent: () => boolean,
): Promise<BotCapabilityCatalog> {
  const maker = window.electronAPI.maker;
  const mcpResult = await maker.listCustomMcpServers({
    agentKind: session.runtimePending?.profile.agentKind ?? session.runtimeEffective?.agentKind ?? dbToMakerEngineKind(session.agentKind),
    botSessionId,
    ...(modelChain.length ? { modelChain } : {}),
  });
  const agentKind = mcpResult.agentKind;
  if (!isCurrent() || !agentKind) return {};
  const next: BotCapabilityCatalog = {};
  const skillParams = {
    forceReload: true,
    workingDir: session.workingDir ?? undefined,
    remoteHostId: session.remoteHostId ?? undefined,
  };
  const skillEngines = mcpResult.engineKind ? [mcpResult.engineKind, agentKind] : [agentKind];
  const [toolsetResult, ...skillResults] = await Promise.allSettled([
    maker.plugins.list(session.workingDir ?? undefined, true, {
      botId,
      agentKind,
      remoteHostId: session.remoteHostId,
    }),
    ...skillEngines.map((kind) => maker.listAgentSkills(kind, skillParams)),
  ] as const);
  const catalogs = skillResults.flatMap((result) =>
    result.status === 'fulfilled' && result.value.success ? [result.value.skills ?? []] : []);
  if (catalogs.length < skillResults.length) next.unconfirmed = { skill: true };
  if (catalogs.length) {
    const discovered = catalogs.flat();
    const skillsByName = new Map<string, (typeof discovered)[number]>();
    for (const item of discovered) {
      const kept = skillsByName.get(item.name);
      if (kept?.cindyOfficial && kept.enabled !== false && kept.runtimeStatus !== 'failed' && !item.cindyOfficial) continue;
      skillsByName.set(item.name, item);
    }
    next.skill = [...skillsByName.values()].map((item) => ({
      id: item.name,
      name: item.name,
      description: item.description,
      cindyOfficial: item.cindyOfficial,
      available: item.enabled !== false && item.runtimeStatus !== 'failed',
    }));
  }
  next.mcp = mcpResult.servers.map((item) => ({ id: item.id, name: item.name, available: item.available === true }));
  if (toolsetResult.status === 'fulfilled')
    next.toolset = toolsetResult.value
      .filter((item) => !['memory', 'xdt_helper', 'scheduler', 'lsp'].includes(item.id))
      .map((item) => ({
        id: item.id, name: item.name, description: item.description, available: item.available === true,
        tool: { enabled: item.effectiveEnabled, workingDir: session.remoteHostId ? null : session.workingDir ?? null },
      }));
  return next;
}

function useModelDefaults() {
  useSyncExternalStore(subscribeBotGlobalModel, () => JSON.stringify(getEffectiveBotModelChain()));
  return { modelChain: getEffectiveBotModelChain() };
}

function useHiddenVendors(): MakerVendor[] {
  useProviders();
  const { availableVendors, loaded } = useAvailableAgents();
  return useMemo<MakerVendor[]>(() => {
    if (!loaded) return [];
    return (['cc', 'codex', 'pi'] as const).filter((item) => !availableVendors.has(item));
  }, [loaded, availableVendors]);
}

export const localBotSettingsTarget: BotSettingsTarget = {
  kind: 'local',
  online: true,
  pages: new Set<string>(ALL_PAGES),
  projectRepository: (botId, retry) => api().projectRepository(botId, retry),
  profile: {
    update: (...args) => updateBotProfile(...args),
    chooseAvatar: (...args) => chooseBotAvatar(...args),
    retryInvitation: (...args) => retryBotInvitation(...args),
  },
  lifecycle: { run: (request) => runBotLifecycleAction(request) },
  useModelDefaults,
  useHiddenVendors,
  useRoster: () => useBotProfiles(),
  memory: {
    list: (...args) => api().memory.list(...args),
    read: (...args) => api().memory.read(...args),
    update: (...args) => api().memory.update(...args),
    delete: (...args) => api().memory.delete(...args),
  },
  skills: {
    core: () => api().skills.core(),
    read: (...args) => api().skills.read(...args),
    save: (...args) => api().skills.save(...args),
    setEnabled: (...args) => api().skills.setEnabled(...args),
    delete: (...args) => api().skills.delete(...args),
  },
  history: { search: (body) => api().searchHistory(body) as Promise<ConversationSearchResponse> },
  capabilities: {
    load: (bot, modelChain, isCurrent) => loadCatalog(bot, modelChain, isCurrent),
    loadPersonal,
    watch(bot, refresh) {
      const changed = (sessionId: string, patch: Partial<Session>) => {
        if (sessionId === bot.canonicalSessionId && CATALOG_PATCH_KEYS.some((key) => key in patch)) refresh();
      };
      const offLocal = onPatch(changed);
      const offPush = window.electronAPI.localDb?.sessionsPush?.onPatched(({ sessionId, patch }, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) changed(sessionId, patch);
      });
      const offMcp = window.electronAPI.maker.onMcpChanged(refresh);
      return () => {
        offLocal();
        offPush?.();
        offMcp();
      };
    },
  },
  channels: {
    get im() {
      return botImConnectionApi();
    },
    canEnterCredentials: true,
    wechat: null,
    x: null,
  },
  voice: {
    models: () => window.electronAPI.voiceConversation.models(),
    voices: (...args) => window.electronAPI.voiceConversation.voices(...args),
    preference: (...args) => window.electronAPI.voiceConversation.preference(...args),
    setPreference: (...args) => window.electronAPI.voiceConversation.setPreference(...args),
    refreshCatalog: async () => {
      await window.electronAPI.maker.refreshBuiltinProviderModels('xd');
    },
    get previewApi() {
      return window.electronAPI.voiceConversation;
    },
  },
};
