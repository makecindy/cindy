import { createContext, useContext } from 'react';

import type { MakerVendor } from '@/lib/ccAgent.types';
import type { BotLifecycleActionRequest, BotLifecycleActionResult } from '../../../shared/botLifecycle';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ConversationSearchResponse } from '../../../shared/conversationSearch';
import type { BotSkillSummary } from '../../../shared/botSkill';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';
import type { BotProfile, BotProfileUpdatePatch } from './botStore';

export type BotCapabilityKind = 'skill' | 'mcp' | 'toolset';
export type BotCapabilityEntry = {
  id: string;
  name: string;
  description?: string;
  available: boolean;
  personal?: boolean;
  cindyOfficial?: boolean;
  missing?: boolean;
  tool?: { enabled: boolean; workingDir: string | null };
};
export type BotCapabilityCatalog = Partial<Record<BotCapabilityKind, BotCapabilityEntry[]>> & {
  personalFailed?: boolean;
  retriedPersonal?: BotCapabilityEntry[];
  unconfirmed?: Partial<Record<BotCapabilityKind, boolean>>;
};

type Bots = NonNullable<Window['electronAPI']['localDb']>['bots'];
type VoiceApi = Window['electronAPI']['voiceConversation'];
type ImConnectionApi = Window['electronAPI']['botImConnection'];
type WechatApi = Window['electronAPI']['wechatBot'];

export interface BotModelDefaults {
  modelChain: BotModelRoute[];
  modelGroups?: ModelGroupsConfig;
}

export interface BotSettingsTarget {
  kind: 'local' | 'remote';
  deviceId?: string;
  deviceName?: string;
  online: boolean;
  pages: ReadonlySet<string>;
  projectRepository?: (botId: string, retry: boolean) => Promise<import('../../../shared/botProjectMode').BotProjectRepositoryStatus>;
  profile: {
    update(botId: string, patch: BotProfileUpdatePatch): Promise<BotProfile>;
    chooseAvatar(botId: string, avatarImageBase64?: string): Promise<BotProfile | null>;
    retryInvitation(botId: string): Promise<void>;
  };
  lifecycle: { run(request: BotLifecycleActionRequest): Promise<BotLifecycleActionResult> };
  useModelDefaults(): BotModelDefaults;
  useHiddenVendors(): MakerVendor[];
  useRoster(): ReadonlyArray<{ id: string; name: string; status?: string }>;
  memory: Bots['memory'];
  skills: Bots['skills'] | null;
  history: { search(body: { botId: string; query: string; limit: number }): Promise<ConversationSearchResponse> };
  capabilities: {
    load(bot: BotProfile, modelChain: BotModelRoute[], isCurrent: () => boolean): Promise<BotCapabilityCatalog>;
    loadPersonal?(botId: string): Promise<BotCapabilityEntry[]>;
    watch(bot: BotProfile, refresh: () => void): () => void;
  };
  channels: {
    im: ImConnectionApi | null;
    canEnterCredentials: boolean;
    wechat: WechatApi | null;
    x: {
      get(): Promise<{ available: boolean; visible?: boolean; enabled: boolean; connected: boolean; companionBotId: string | null }>;
      setCompanion(assign: boolean, expectedBotId: string | null): Promise<{ companionBotId: string | null }>;
    } | null;
  };
  voice: Pick<VoiceApi, 'models' | 'voices' | 'preference' | 'setPreference'> & {
    refreshCatalog?(): Promise<void>;
    previewApi?: VoiceApi;
  };
}

export const BotSettingsTargetContext = createContext<BotSettingsTarget | null>(null);
export const useOptionalBotSettingsTarget = () => useContext(BotSettingsTargetContext);

export type { BotSkillSummary };
