import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type {
  BotGroupJoinScope,
  BotGroupJoinVerification,
  BotGroupMemberView,
  BotGroupSummary,
  ChatGroupAction,
} from '../../../shared/botGroupChat';
import {
  groupBotNeedsServerToolsGrant,
  type GroupBotGuestPermission,
  type GroupBotSettingsPatch,
  type GroupBotSettingsView,
} from '../../../shared/groupBotSettings';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import { refreshBotGroups } from './botGroupStore';
import { hostDeclaresBotSettings, invokeBotSettings, readBotSettingsCaps } from './remoteBotSettingsClient';
import { unpinBotGroup } from './teammatesSectionPrefs';

type ManageResult = Awaited<ReturnType<Window['electronAPI']['maker']['chatServer']['manage']>>;

export type ManagedChatGroup = { current: false } | { current: true; result: ManageResult; unpinned: boolean };

function removesFromSidebar(action: ChatGroupAction, selfActorId: string | undefined): boolean {
  return (action.type === 'archive' && action.archived)
    || action.type === 'dissolve'
    || action.type === 'hide'
    || (action.type === 'member' && action.action === 'leave' && action.actorId === selfActorId);
}

export async function manageChatGroup(groupId: string, action: ChatGroupAction, selfActorId?: string): Promise<ManagedChatGroup> {
  const owner = getDataOwnerGeneration();
  const result = await window.electronAPI.maker.chatServer.manage({ groupId, action });
  if (!isDataOwnerGenerationCurrent(owner)) return { current: false };
  const unpinned = !result.ok || !removesFromSidebar(action, selfActorId) || unpinBotGroup(owner.dataOwnerId, groupId);
  if (result.ok || (result.errorCode === 'REVISION_CONFLICT' && action.type !== 'hide')) refreshBotGroups();
  return { current: true, result, unpinned };
}

export function joinScopeChange(
  scope: BotGroupJoinScope,
  current: { joinVerification: BotGroupJoinVerification; publicAddress?: string },
): { joinScope: BotGroupJoinScope; joinVerification?: BotGroupJoinVerification; disablePublicAddress?: boolean } {
  return {
    joinScope: scope,
    ...(scope === 'org_only' && current.joinVerification === 'external_approval' ? { joinVerification: 'open' as const } : {}),
    ...(scope === 'org_only' && current.publicAddress ? { disablePublicAddress: true } : {}),
  };
}

export function topicModeChange(
  on: boolean,
  replyMode: BotGroupSummary['replyMode'],
): { chatMode: NonNullable<BotGroupSummary['chatMode']>; replyMode?: BotGroupSummary['replyMode'] } {
  return { chatMode: on ? 'topic' : 'standard', ...(on && replyMode === 'all' ? { replyMode: 'mentioned' as const } : {}) };
}

export function groupMemberCloudActor(cloud: Pick<CompanionCloudSnapshot, 'enabled' | 'actors'>, member: BotGroupMemberView) {
  if (!cloud.enabled) return undefined;
  return cloud.actors.find(candidate =>
    (member.actorId && candidate.id === member.actorId) || candidate.externalId === member.botId,
  );
}

export function groupMemberRemoteDeviceId(
  cloud: Pick<CompanionCloudSnapshot, 'enabled' | 'actors'>,
  member: BotGroupMemberView,
  selfDeviceId: string | null,
): string | null {
  if (member.homeDeviceId && member.homeDeviceId !== selfDeviceId) return member.homeDeviceId;
  const actor = groupMemberCloudActor(cloud, member);
  return actor?.homeDeviceId && actor.homeDeviceId !== selfDeviceId ? actor.homeDeviceId : null;
}

export async function remoteGroupBotSettingsSupported(deviceId: string): Promise<boolean> {
  if (!(await hostDeclaresBotSettings(deviceId))) return false;
  const { ops } = await readBotSettingsCaps(deviceId);
  return ops.includes('groupSettings.get') && ops.includes('groupSettings.set') && ops.includes('groupSettings.resumeGuests');
}

export interface GroupBotSettingsClient {
  read(): Promise<GroupBotSettingsView>;
  write(patch: GroupBotSettingsPatch): Promise<GroupBotSettingsView>;
  resumeGuests(): Promise<GroupBotSettingsView>;
}

export function groupBotSettingsClient(groupId: string, botId: string, remoteDeviceId: string | null): GroupBotSettingsClient | null {
  if (remoteDeviceId) {
    return {
      read: () => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.get', botId, { groupId }),
      write: patch => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.set', botId, { groupId, patch }),
      resumeGuests: () => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.resumeGuests', botId, { groupId }),
    };
  }
  const maker = window.electronAPI.maker;
  if (typeof maker?.groupBotSettingsGet !== 'function' || typeof maker.groupBotSettingsSet !== 'function'
    || typeof maker.groupBotSettingsResumeGuests !== 'function') return null;
  return {
    read: () => maker.groupBotSettingsGet({ groupId, botId }),
    write: patch => maker.groupBotSettingsSet({ groupId, botId, patch }),
    resumeGuests: () => maker.groupBotSettingsResumeGuests({ groupId, botId }),
  };
}

export function serverAccessForGuests(permission: GroupBotGuestPermission): 'chat' | 'tools' {
  return groupBotNeedsServerToolsGrant(permission) ? 'tools' : 'chat';
}
