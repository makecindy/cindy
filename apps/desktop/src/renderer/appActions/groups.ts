import type { AppActionHandlers } from '../../shared/appActions/define';
import type { groupsActions } from '../../shared/appActions/groups';
import type {
  BotGroupDetail,
  BotGroupMemberView,
  BotGroupMutationResult,
  BotGroupSummary,
  ChatGroupAction,
} from '../../shared/botGroupChat';
import {
  groupRepositoryLabel,
  parseGroupRepository,
  resolveBotGroupBotInvitePermission,
  resolveBotGroupMemberInvitePermission,
} from '../../shared/botGroupChat';
import { isChatInviteLink } from '../../shared/chatInvitation';
import type { GroupBotSettingsPatch, GroupBotSettingsView } from '../../shared/groupBotSettings';
import { BOT_GROUP_MIN_MEMBERS } from '@cindy/maker-shared/botGroupChat';
import { chatGroupMembership } from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { ensureBotProfilesLoaded } from '@/features/bots/botStore';
import {
  editBotGroupPlanStep,
  refreshBotGroups,
  runBotGroupPlanAction,
  setBotGroupAutoContinue,
} from '@/features/bots/botGroupStore';
import {
  groupBotSettingsClient,
  groupMemberCloudActor,
  groupMemberRemoteDeviceId,
  joinScopeChange,
  manageChatGroup,
  remoteGroupBotSettingsSupported,
  serverAccessForGuests,
  topicModeChange,
  type GroupBotSettingsClient,
} from '@/features/bots/chatGroupActions';
import { cloudRemoteBots, withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { getCompanionCloudSnapshot } from '@/features/bots/companionCloudStore';
import {
  pinBotGroup,
  readLocallyHiddenBotGroupIds,
  readPinnedBotGroups,
  unpinBotGroup,
  writeLocallyHiddenBotGroupIds,
} from '@/features/bots/teammatesSectionPrefs';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { askRepositoryTrust } from '@/lib/repositoryTrust';
import { extractIpcError } from '@/utils/ipcError';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

type GroupUpdate = Extract<ChatGroupAction, { type: 'update' }>;
type GroupChange = Partial<Omit<GroupUpdate, 'type' | 'expectedRevision'>>;

const maker = () => window.electronAPI.maker;
const server = () => maker().chatServer;

function owner(): string {
  return getDataOwnerGeneration().dataOwnerId ?? unavailable('请先登录 Cindy。');
}

function accepted<T extends { ok: boolean }>(result: T | null | undefined): Extract<T, { ok: true }> {
  if (!result) throw new AppActionError('ACCOUNT_CHANGED', '操作期间账号发生了变化，请重新查看结果。');
  if (!result.ok) throw new AppActionError((result as unknown as { errorCode?: string }).errorCode ?? 'REQUEST_FAILED');
  return result as Extract<T, { ok: true }>;
}

async function load(groupId: string): Promise<BotGroupDetail> {
  const { group } = accepted(await maker().getBotGroup(groupId));
  if (group.conversationKind === 'direct') throw new AppActionError('GROUP_NOT_FOUND', '这是一对一聊天，不是群聊。');
  return group;
}

async function loadShared(groupId: string): Promise<BotGroupDetail> {
  const group = await load(groupId);
  if (!group.serverBacked) unavailable('这是只在这台电脑上的旧群，不支持这项操作。');
  if (group.dissolvedAt) throw new AppActionError('GROUP_DISSOLVED', '这个群已经解散。');
  return group;
}

async function loadManaged(groupId: string): Promise<BotGroupDetail> {
  const group = await loadShared(groupId);
  if (!chatGroupMembership(group).manager) throw new AppActionError('GROUP_MANAGER_REQUIRED', '只有群主和管理员可以修改。');
  return group;
}

async function settled(groupId: string, applied: (group: BotGroupDetail) => boolean): Promise<BotGroupDetail> {
  const sameAccount = pinAccount();
  for (let attempt = 0; ; attempt += 1) {
    sameAccount();
    const group = await load(groupId);
    if (applied(group)) return group;
    if (attempt >= 3) throw new AppActionError('NOT_CONFIRMED', '服务器已接受，但重新读取时还没有看到变化，请稍后用 group.read 确认。');
    sameAccount();
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

const revisionOf = (group: BotGroupSummary): number => group.revision ?? unavailable('群资料还没有同步完成，请稍后再试。');
const requireSupport = (supported: boolean | undefined) => { if (supported !== true) unavailable('这个群或当前服务还不支持这项设置。'); };
const requireActive = (group: BotGroupSummary) => { if (group.archived) throw new AppActionError('GROUP_ARCHIVED', '这个群已归档，请先取消归档。'); };

const hasMember = (group: BotGroupSummary, actorId: string) => group.members.some(member => member.actorId === actorId);

function memberOf(group: BotGroupSummary, actorId: string): BotGroupMemberView {
  const member = group.members.find(candidate => candidate.actorId === actorId);
  if (!member) throw new AppActionError('MEMBER_NOT_FOUND', '群里没有这位成员。');
  return member;
}

function selfOf(group: BotGroupSummary): BotGroupMemberView & { actorId: string } {
  const self = chatGroupMembership(group).self;
  if (!self?.actorId) throw new AppActionError('MEMBER_NOT_FOUND', '你不在这个群里。');
  return { ...self, actorId: self.actorId };
}

async function manage(group: BotGroupSummary, action: ChatGroupAction) {
  const managed = await manageChatGroup(group.id, action, chatGroupMembership(group).self?.actorId);
  return accepted(managed.current ? managed.result : null);
}

async function updateLocal(input: Parameters<ReturnType<typeof maker>['updateBotGroup']>[0]): Promise<Extract<BotGroupMutationResult, { ok: true }>> {
  const sameAccount = pinAccount();
  const generation = getDataOwnerGeneration();
  sameAccount();
  const result = await maker().updateBotGroup(input);
  sameAccount();
  const done = accepted(isDataOwnerGenerationCurrent(generation) ? result : null);
  sameAccount();
  refreshBotGroups();
  return done;
}

const joinPolicy = (group: BotGroupSummary) => ({
  joinScope: group.joinScope ?? 'any',
  joinVerification: group.joinVerification ?? 'open',
  memberInvitePermission: resolveBotGroupMemberInvitePermission(group),
  botInvitePermission: resolveBotGroupBotInvitePermission({ botInvitePermission: group.botInvitePermission, isOrgGroup: Boolean(group.orgName) }),
});

function view(group: BotGroupDetail) {
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  const membership = chatGroupMembership(group);
  return {
    id: group.id, name: group.name, topic: group.topic ?? '', description: group.description ?? '', organization: group.orgName ?? null,
    onlyOnThisComputer: group.serverBacked !== true,
    myRole: membership.owner ? 'owner' : membership.manager ? 'admin' : 'member', canLeave: membership.canLeave,
    mustTransferToLeave: membership.mustTransferToLeave, mustDissolveToLeave: membership.mustDissolveToLeave,
    archived: group.archived === true, dissolved: Boolean(group.dissolvedAt),
    pinned: Boolean(readPinnedBotGroups(ownerId)[group.id]), hiddenHere: readLocallyHiddenBotGroupIds(ownerId).includes(group.id),
    rules: {
      replyMode: group.replyMode, speakingMode: group.speakingMode, topicMode: group.chatMode === 'topic',
      topicPostPermission: group.topicPostPermission ?? 'all', slowmodeSeconds: group.slowmodeSeconds ?? 0,
      topicPostSlowmodeSeconds: group.topicPostSlowmodeSeconds ?? 0, allowMemberMentionAll: group.allowMemberMentionAll === true,
      allowMentionAllBots: group.allowMentionAllBots === true, botReplyInThread: group.botReplyInThread === true,
      cindyAnswers: group.assistantEnabled === true,
    },
    joinRules: { ...joinPolicy(group), organizationLocks: group.orgPolicyLocks ?? null, hasPublicAddress: Boolean(group.publicAddress) },
    pendingJoinRequests: group.pendingJoinRequestCount ?? 0, canInvite: group.canInvite === true, canAddCompanions: group.canInviteBots !== false,
    notifications: group.notificationMode ?? null,
    folder: group.projectDir, folderIsAutomatic: group.projectDirAuto === true, repository: group.project ? groupRepositoryLabel(group.project) : null,
    cindyComputerId: group.assistantDeviceId ?? null, cindyComputers: group.assistantComputers ?? [],
    waitingForComputer: (group.assistantDeviceWaits ?? []).map(({ executionId, requestText }) => ({ executionId, requestText })),
    members: group.members.map(member => ({
      actorId: member.actorId ?? null, botId: member.actorKind === 'human' ? undefined : member.botId, name: member.name,
      nickname: member.nickname ?? null, kind: member.assistant ? 'cindy' : member.actorKind ?? 'bot', role: member.role ?? 'member',
      isMe: member.isSelf === true, isMine: member.isOwned === true, external: member.external === true,
      ...(member.ownerName ? { owner: member.ownerName } : {}), ...(member.guestAccess ? { guestAccess: member.guestAccess } : {}),
    })),
  };
}

async function readGroup(groupId: string) {
  return view(await load(groupId));
}

async function save(group: BotGroupDetail, change: GroupChange) {
  const sameAccount = pinAccount();
  sameAccount();
  await manage(group, {
    type: 'update', name: group.name, topic: group.topic ?? '', description: group.description ?? '',
    responseMode: group.replyMode, speakingMode: group.speakingMode, ...change, expectedRevision: revisionOf(group),
  });
  sameAccount();
  return view(await settled(group.id, next => {
    sameAccount();
    const seen: Record<string, unknown> = {
      ...next, ...joinPolicy(next), topic: next.topic ?? '', description: next.description ?? '', responseMode: next.replyMode,
      assistant: next.assistantEnabled === true, disablePublicAddress: !next.publicAddress,
      allowMemberInvites: next.allowMemberInvites === true, allowMemberMentionAll: next.allowMemberMentionAll === true,
      allowMentionAllBots: next.allowMentionAllBots === true, botReplyInThread: next.botReplyInThread === true,
      slowmodeSeconds: next.slowmodeSeconds ?? 0, topicPostSlowmodeSeconds: next.topicPostSlowmodeSeconds ?? 0,
      chatMode: next.chatMode ?? 'standard', topicPostPermission: next.topicPostPermission ?? 'all',
    };
    sameAccount();
    return Object.entries(change).every(([field, value]) => value === undefined || seen[field] === value);
  }));
}

interface CompanionTarget { group: BotGroupDetail; member: BotGroupMemberView; client: GroupBotSettingsClient }

async function companion(groupId: string, actorId: string): Promise<CompanionTarget> {
  const group = await loadShared(groupId);
  const member = memberOf(group, actorId);
  if (member.actorKind !== 'bot' || member.isOwned !== true || member.assistant === true) {
    throw new AppActionError('ACTOR_NOT_OWNED', '只能设置自己的伙伴。');
  }
  const cloud = getCompanionCloudSnapshot();
  const selfDeviceId = cloud.selfDeviceId ?? group.assistantSelfDeviceId ?? getCurrentAuthDeviceId();
  const here = !member.homeDeviceId || member.homeDeviceId === selfDeviceId;
  const local = here && withoutShadowedBots(await ensureBotProfilesLoaded(), cloud).some(bot => bot.id === member.botId);
  const deviceId = local ? null : groupMemberRemoteDeviceId(cloud, member, selfDeviceId);
  if (!local && !deviceId) unavailable('找不到这位伙伴所在的电脑。');
  if (deviceId && !(await remoteGroupBotSettingsSupported(deviceId))) unavailable('伙伴所在的电脑需要在线并更新 Cindy。');
  const botId = local ? member.botId : groupMemberCloudActor(cloud, member)?.externalId || member.botId;
  return { group, member, client: groupBotSettingsClient(group.id, botId, deviceId) ?? unavailable() };
}

function companionView(member: BotGroupMemberView, { settings, runtime, effectiveProjectDir, availableProjects }: GroupBotSettingsView) {
  return {
    actorId: member.actorId, name: member.name, guestsCanAsk: (member.guestAccess ?? 'chat') !== 'none', guestAccess: member.guestAccess ?? 'chat',
    guestPermission: settings.guestPermission, whoCanAsk: settings.whoCanAsk, trustedMemberIds: settings.trustedMemberIds,
    allowGuestMemory: settings.allowGuestMemory,
    project: settings.projectMode === 'project' && settings.projectDir ? { path: settings.projectDir } : settings.projectMode,
    effectiveProject: effectiveProjectDir, availableProjects, systemPrompt: settings.systemPrompt,
    model: settings.modelRoute ? { agent: settings.modelRoute.agentKind, model: settings.modelRoute.model } : 'follow',
    idleGuestLimitEnabled: settings.idleGuestLimitEnabled, idleGuestLimitMax: settings.idleGuestLimitMax, guestsPaused: runtime.guestPaused,
  };
}

async function setGuestAccess(group: BotGroupSummary, member: BotGroupMemberView, access: 'none' | 'chat' | 'tools') {
  const sameAccount = pinAccount();
  if (!member.actorId || member.accessRevision === undefined) unavailable('伙伴在本群的权限还没有同步完成，请稍后再试。');
  sameAccount();
  await manage(group, { type: 'botAccess', actorId: member.actorId!, access, expectedRevision: member.accessRevision! });
}

async function hiddenEverywhere() {
  const list = server().hiddenGroups;
  if (!list) return [];
  return accepted(await list({ type: 'list' })).groups;
}

function plansView(group: BotGroupDetail) {
  return {
    groupId: group.id,
    plans: group.plans.map(plan => ({
      id: plan.id, status: plan.status, organizer: plan.organizerName, currentStep: plan.currentStep, canManage: plan.canManage !== false,
      ...(plan.autoContinue === undefined ? {} : { autoContinue: plan.autoContinue }),
      steps: plan.steps.map(({ position, botId, botName, task, status }) => ({ position, botId, botName, task, status })),
    })),
  };
}

async function planIn(groupId: string, planId: string) {
  const group = await load(groupId);
  const plan = group.plans.find(candidate => candidate.id === planId);
  if (!plan) throw new AppActionError('PLAN_NOT_FOUND', '群里没有这份分工。');
  return { group, plan };
}

export const groupsHandlers: AppActionHandlers<typeof groupsActions> = {
  'group.read': ({ groupId }) => readGroup(groupId),
  'group.list-hidden': async () => {
    const sameAccount = pinAccount();
    const onThisComputer = readLocallyHiddenBotGroupIds(owner());
    sameAccount();
    const [listed, onAllDevices] = await Promise.all([maker().listBotGroups(), hiddenEverywhere()]);
    sameAccount();
    const names = new Map(accepted(listed).groups.map(group => [group.id, group.name]));
    return {
      onThisComputer: onThisComputer.filter(id => names.has(id)).map(id => ({ id, name: names.get(id) })),
      onAllDevices: onAllDevices.map(({ id, name, dissolvedAt }) => ({ id, name, dissolved: Boolean(dissolvedAt) })),
    };
  },
  'group.list-my-companions': async () => ({
    companions: accepted(await server().ownedBots()).bots.map(({ actorId, botId, name }) => ({ actorId, botId, name })),
  }),
  'group.create': async ({ name, companionIds }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const shared = (await server().status()).enabled;
    if (!shared && companionIds.length < BOT_GROUP_MIN_MEMBERS) throw new AppActionError('MEMBERS_REQUIRED', '至少选择一位伙伴。');
    sameAccount();
    const known = new Set((await ensureBotProfilesLoaded()).map(bot => bot.id));
    if (companionIds.some(id => !known.has(id))) throw new AppActionError('BOT_NOT_FOUND', '这台电脑上没有其中的某位伙伴。');
    const generation = getDataOwnerGeneration();
    sameAccount();
    const result = await maker().createBotGroup({ name, botIds: [...new Set(companionIds)] });
    sameAccount();
    const { groupId } = accepted(isDataOwnerGenerationCurrent(generation) ? result : null);
    sameAccount();
    refreshBotGroups();
    sameAccount();
    return readGroup(groupId).catch(() => ({ id: groupId, name }));
  },
  'group.update-profile': async ({ groupId, ...change }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    sameAccount();
    if (group.serverBacked) {
      const managed = await loadManaged(groupId);
      sameAccount();
      return save(managed, change);
    }
    if (change.topic !== undefined || change.description !== undefined) unavailable('旧群只能修改名称。');
    sameAccount();
    await updateLocal({ groupId, name: change.name });
    sameAccount();
    return readGroup(groupId);
  },
  'group.update-rules': async ({ groupId, topicMode, cindyAnswers, replyMode, ...rest }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const current = await load(groupId);
    if (!current.serverBacked) {
      const { speakingMode, ...unsupported } = rest;
      if (topicMode !== undefined || cindyAnswers !== undefined || Object.values(unsupported).some(value => value !== undefined)) {
        unavailable('旧群只能修改接话方式和发言顺序。');
      }
      sameAccount();
      await updateLocal({ groupId, ...(replyMode ? { replyMode } : {}), ...(speakingMode ? { speakingMode } : {}) });
      sameAccount();
      return readGroup(groupId);
    }
    sameAccount();
    const group = await loadManaged(groupId);
    const topicAfter = topicMode ?? group.chatMode === 'topic';
    if (topicMode !== undefined) requireSupport(group.supportsTopicMode);
    if (rest.topicPostPermission !== undefined || rest.topicPostSlowmodeSeconds !== undefined) {
      requireSupport(group.supportsTopicMode);
      if (!topicAfter) unavailable('这项设置只在话题模式下有效。');
    }
    if (rest.slowmodeSeconds !== undefined || rest.topicPostSlowmodeSeconds !== undefined) requireSupport(group.supportsSlowmode);
    if (rest.allowMemberMentionAll !== undefined) requireSupport(group.supportsMemberMentionAll);
    if (rest.allowMentionAllBots !== undefined) {
      requireSupport(group.supportsMentionAudiences);
      if (!chatGroupMembership(group).owner) throw new AppActionError('GROUP_OWNER_REQUIRED', '只有群主可以修改这一项。');
    }
    if (rest.botReplyInThread !== undefined) {
      requireSupport(group.supportsBotReplyInThread);
      if (topicAfter) unavailable('话题模式下伙伴总是在话题里回复。');
    }
    if (cindyAnswers !== undefined) requireSupport(group.supportsGroupAssistant);
    if (rest.speakingMode !== undefined && group.singleSpeaker) unavailable('这个群同一时间只有一位伙伴发言。');
    const { speakingMode: _speakingMode, allowMentionAllBots: _allowMentionAllBots, ...activeOnly } = rest;
    if (topicMode !== undefined || Object.values(activeOnly).some(value => value !== undefined)) requireActive(group);
    const topic: Partial<ReturnType<typeof topicModeChange>> = topicMode === undefined ? {} : topicModeChange(topicMode, replyMode ?? group.replyMode);
    sameAccount();
    return save(group, {
      ...rest,
      ...(topic.chatMode ? { chatMode: topic.chatMode } : {}),
      ...(replyMode || topic.replyMode ? { responseMode: topic.replyMode ?? replyMode } : {}),
      ...(cindyAnswers === undefined ? {} : { assistant: cindyAnswers }),
    });
  },
  'group.update-join-rules': async ({ groupId, ...change }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    requireActive(group);
    if (!group.supportsJoinControl) {
      const invites = change.memberInvitePermission;
      const onlyInvites = invites !== undefined && Object.values(change).filter(value => value !== undefined).length === 1;
      if (!group.supportsMemberInvites || !onlyInvites || invites === 'org_members') unavailable('这个群还不支持这项入群设置。');
      sameAccount();
      return save(group, { allowMemberInvites: invites === 'all_members' });
    }
    sameAccount();
    const policy = joinPolicy(group);
    const scope = change.joinScope ?? policy.joinScope;
    const verification = change.joinVerification ?? policy.joinVerification;
    if (change.joinScope !== undefined && !group.orgName) unavailable('只有组织的群可以限制为本组织成员。');
    if (change.joinScope === 'any' && group.orgPolicyLocks?.joinScope === 'org_only') unavailable('组织规定这个群只能由本组织成员加入。');
    if (change.joinVerification === 'external_approval' && (!group.orgName || scope !== 'any')) unavailable('这个群不区分外部成员。');
    const minimum = scope === 'any' ? group.orgPolicyLocks?.minExternalVerification : undefined;
    if ((minimum && verification === 'open') || (minimum === 'approval_required' && verification === 'external_approval')) {
      unavailable('组织规定外部成员入群需要审核。');
    }
    sameAccount();
    return save(group, {
      ...change,
      ...(change.joinScope === undefined ? {} : joinScopeChange(change.joinScope, { joinVerification: verification, publicAddress: group.publicAddress })),
    });
  },
  'group.set-nickname': async ({ groupId, nickname }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    sameAccount();
    await manage(group, { type: 'nickname', actorId: selfOf(group).actorId, nickname: nickname || null });
    sameAccount();
    const next = await settled(groupId, group => (selfOf(group).nickname || null) === (nickname || null));
    sameAccount();
    return { groupId, name: selfOf(next).name, nickname: selfOf(next).nickname ?? null };
  },
  'group.set-notifications': async ({ groupId, mode }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireSupport(group.supportsNotificationSettings);
    sameAccount();
    await manage(group, { type: 'notifications', mode });
    sameAccount();
    const next = await settled(groupId, group => group.notificationMode === mode);
    return { groupId, notifications: next.notificationMode };
  },
  'group.set-project': async ({ groupId, folder, repository }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    sameAccount();
    if (group.serverBacked) await loadManaged(groupId);
    if (repository !== undefined) {
      requireSupport(group.serverBacked && group.supportsGroupProject);
      const parsed = repository === null ? null : parseGroupRepository(repository);
      if (repository !== null && !parsed) throw new AppActionError('INVALID_REPOSITORY', '请给出有效的代码仓库链接。');
      if (parsed?.kind === 'git' && group.supportsGroupProjectGit !== true) unavailable('这个群只支持 GitHub 仓库。');
    }
    if (folder) {
      const generation = getDataOwnerGeneration();
      sameAccount();
      await askRepositoryTrust(folder);
      sameAccount();
      if (!isDataOwnerGenerationCurrent(generation)) accepted(null);
    }
    sameAccount();
    const result = await updateLocal({
      groupId, ...(folder === undefined ? {} : { projectDir: folder }), ...(repository === undefined ? {} : { repository }),
    });
    sameAccount();
    const next = await readGroup(groupId);
    return { groupId, folder: next.folder, folderIsAutomatic: next.folderIsAutomatic, repository: next.repository,
      ...(result.folderRepository ? { folderRepository: result.folderRepository } : {}) };
  },
  'group.set-cindy-computer': async ({ groupId, deviceId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireActive(group);
    if (!group.assistantComputers?.some(computer => computer.id === deviceId)) {
      throw new AppActionError('DEVICE_NOT_FOUND', '这台电脑不在可选列表里。');
    }
    sameAccount();
    await manage(group, { type: 'assistantDevice', deviceId });
    sameAccount();
    const next = await settled(groupId, group => group.assistantDeviceId === deviceId);
    return { groupId, cindyComputerId: next.assistantDeviceId };
  },
  'group.cancel-computer-wait': async ({ groupId, executionId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    if (!group.assistantDeviceWaits?.some(wait => wait.executionId === executionId)) {
      throw new AppActionError('REQUEST_NOT_FOUND', '没有这条等待中的请求。');
    }
    sameAccount();
    await manage(group, { type: 'cancelAssistantDeviceWait', executionId });
    sameAccount();
    const next = await settled(groupId, group => !group.assistantDeviceWaits?.some(wait => wait.executionId === executionId));
    sameAccount();
    return { groupId, waitingForComputer: view(next).waitingForComputer };
  },

  'group.set-role': async ({ groupId, actorId, role }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    if (memberOf(group, actorId).role === 'owner') throw new AppActionError('OWNER_ROLE_FIXED', '群主的角色只能通过转让群主来改变。');
    sameAccount();
    await manage(group, { type: 'member', actorId, action: 'role', role });
    sameAccount();
    const member = memberOf(await settled(groupId, group => memberOf(group, actorId).role === role), actorId);
    return { groupId, actorId, name: member.name, role: member.role };
  },
  'group.transfer-owner': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    if (!chatGroupMembership(group).owner) throw new AppActionError('GROUP_OWNER_REQUIRED', '只有群主可以转让。');
    if (memberOf(group, actorId).actorKind !== 'human') throw new AppActionError('HUMAN_OWNER_REQUIRED', '群主只能转让给真人成员。');
    sameAccount();
    await manage(group, { type: 'transfer', actorId });
    sameAccount();
    return view(await settled(groupId, group => memberOf(group, actorId).role === 'owner'));
  },
  'group.remove-member': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    const member = memberOf(group, actorId);
    if (member.isSelf) throw new AppActionError('USE_LEAVE', '退出群聊请使用 group.leave。');
    sameAccount();
    await manage(group, { type: 'member', actorId, action: 'remove' });
    sameAccount();
    const next = await settled(groupId, group => !hasMember(group, actorId));
    return { groupId, removed: member.name, memberCount: next.members.length };
  },
  'group.ban-member': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    const member = memberOf(group, actorId);
    if (member.isSelf) throw new AppActionError('USE_LEAVE', '不能禁止自己。');
    sameAccount();
    await manage(group, { type: 'member', actorId, action: 'ban' });
    sameAccount();
    const next = await settled(groupId, group => !hasMember(group, actorId));
    return { groupId, actorId, banned: member.name, memberCount: next.members.length };
  },
  'group.unban-member': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    if (hasMember(group, actorId)) throw new AppActionError('MEMBER_EXISTS', '这位成员已经在群里。');
    sameAccount();
    await manage(group, { type: 'member', actorId, action: 'unban' });
    return { groupId, actorId, canJoinAgain: true };
  },
  'group.add-companion': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireActive(group);
    if (group.canInviteBots === false) throw new AppActionError('INVITE_NOT_ALLOWED', '你没有权限在这个群添加伙伴。');
    sameAccount();
    const bot = accepted(await server().ownedBots()).bots.find(candidate => candidate.actorId === actorId);
    if (!bot) throw new AppActionError('BOT_NOT_FOUND', '没有找到这位伙伴。');
    if (hasMember(group, actorId)) throw new AppActionError('MEMBER_EXISTS', '这位伙伴已经在群里。');
    sameAccount();
    await manage(group, { type: 'member', actorId, action: 'invite' });
    sameAccount();
    const member = memberOf(await settled(groupId, group => hasMember(group, actorId)), actorId);
    return { groupId, actorId, name: member.name, guestAccess: member.guestAccess ?? 'chat' };
  },

  'group.read-companion': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { member, client } = await companion(groupId, actorId);
    sameAccount();
    return companionView(member, await client.read());
  },
  'group.update-companion': async ({ groupId, actorId, guestsCanAsk, project, followCompanionModel, ...rest }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { group, member, client } = await companion(groupId, actorId);
    sameAccount();
    const before = await client.read();
    if (typeof project === 'object' && !before.availableProjects.some(option => option.path === project.path)) {
      throw new AppActionError('PROJECT_NOT_FOUND', '伙伴所在的电脑上没有这个项目。');
    }
    sameAccount();
    const humans = new Set(group.members.filter(candidate => candidate.actorKind === 'human').map(candidate => candidate.actorId));
    if (rest.trustedMemberIds?.some(id => !humans.has(id))) throw new AppActionError('MEMBER_NOT_FOUND', '信任名单里有人不在群里。');
    const patch: GroupBotSettingsPatch = {
      ...rest,
      ...(rest.systemPrompt === undefined ? {} : { systemPrompt: rest.systemPrompt.trim() }),
      ...(project === undefined ? {} : typeof project === 'object'
        ? { projectMode: 'project', projectDir: project.path } : { projectMode: project, projectDir: null }),
      ...(followCompanionModel ? { modelRoute: null } : {}),
    };
    const current = member.guestAccess ?? 'chat';
    const enabled = guestsCanAsk ?? current !== 'none';
    const access = enabled ? serverAccessForGuests(rest.guestPermission ?? before.settings.guestPermission) : 'none';
    const syncs = (guestsCanAsk !== undefined || rest.guestPermission !== undefined) && access !== current;
    sameAccount();
    if (syncs && access === 'none') await setGuestAccess(group, member, access);
    sameAccount();
    const saved = Object.keys(patch).length ? await client.write(patch) : before;
    if (syncs && access !== 'none') {
      try {
        sameAccount();
        await setGuestAccess(group, member, access);
      } catch (error) {
        const code = error instanceof AppActionError ? error.code : extractIpcError(error)?.code ?? 'REQUEST_FAILED';
        throw new AppActionError(code, '伙伴设置已保存，但群成员能不能提问和使用工具没有更新成功。');
      }
    }
    sameAccount();
    const next = syncs ? await settled(groupId, group => (memberOf(group, actorId).guestAccess ?? 'chat') === access) : group;
    sameAccount();
    return companionView(memberOf(next, actorId), saved);
  },
  'group.resume-companion': async ({ groupId, actorId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { member, client } = await companion(groupId, actorId);
    sameAccount();
    const resumed = await client.resumeGuests();
    requireApplied(!resumed.runtime.guestPaused);
    sameAccount();
    return companionView(member, resumed);
  },

  'group.create-invite': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireActive(group);
    if (!group.canInvite) throw new AppActionError('INVITE_NOT_ALLOWED', '你没有权限邀请成员。');
    sameAccount();
    const invite = accepted(await server().createInvite({ groupId: group.id, clientId: crypto.randomUUID() }));
    sameAccount();
    return { groupId, group: group.name, link: invite.link, expiresAt: invite.expiresAt, reusable: invite.reusable ?? null,
      isPublicAddress: invite.publicAddress === true, joinRules: joinPolicy(group) };
  },
  'group.revoke-invite': async ({ groupId, link }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    sameAccount();
    const { revoked } = accepted(await server().revokeInvite({ groupId: group.id, link, clientId: crypto.randomUUID() }));
    requireApplied(revoked === true);
    return { groupId, revoked };
  },
  'group.preview-invite': async ({ link }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { publicAddress: _publicAddress, ...preview } = await previewInvite(link);
    return preview;
  },
  'group.accept-invite': async ({ link, note }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const preview = await previewInvite(link);
    const { groupId } = preview;
    if (preview.joined) {
      sameAccount();
      const hidden = (await hiddenEverywhere()).some(group => group.id === groupId);
      return { status: 'already-joined', groupId, name: preview.name, hiddenOnAllDevices: hidden };
    }
    if (preview.pendingRequest) return { status: 'pending-approval', groupId, name: preview.name, requestedAt: preview.pendingRequest.createdAt };
    if (preview.expiresAt && Date.parse(preview.expiresAt) <= Date.now()) throw new AppActionError('INVITATION_EXPIRED', '邀请链接已过期。');
    const generation = getDataOwnerGeneration();
    sameAccount();
    const result = await server().acceptInvite({
      link, clientId: crypto.randomUUID(), ...(preview.requiresApproval ? { mode: 'request' as const, ...(note ? { note } : {}) } : {}),
    });
    sameAccount();
    const joined = accepted(isDataOwnerGenerationCurrent(generation) ? result : null);
    if (joined.status === 'pending') {
      return { status: 'pending-approval', groupId: joined.groupId, name: preview.name, expiresAt: joined.expiresAt ?? null };
    }
    sameAccount();
    refreshBotGroups();
    return { status: 'joined', groupId: joined.groupId, name: preview.name };
  },
  'group.withdraw-request': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    accepted(await server().manage({ groupId, action: { type: 'withdrawJoinRequest' } }));
    return { groupId, withdrawn: true };
  },
  'group.list-join-requests': async ({ groupId, before }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    requireSupport(group.supportsJoinControl);
    sameAccount();
    const page = accepted(await server().manage({
      groupId: group.id, action: { type: 'listJoinRequests', status: 'pending', limit: 50, ...(before ? { before } : {}) },
    })).joinRequests;
    sameAccount();
    return { groupId, requests: (page?.requests ?? []).map(({ avatarUrl: _avatarUrl, ...request }) => request), nextBefore: page?.nextBefore ?? null };
  },
  'group.decide-join-request': async ({ groupId, requestId, decision, reason }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    requireSupport(group.supportsJoinControl);
    requireActive(group);
    sameAccount();
    const { finalStatus } = await manage(group, { type: 'decideJoinRequest', requestId, decision, ...(reason ? { reason } : {}) });
    requireApplied(finalStatus === undefined || (finalStatus === 'approved') === (decision === 'approve'));
    sameAccount();
    return { groupId, requestId, decision, finalStatus: finalStatus ?? null, pendingJoinRequests: (await load(groupId)).pendingJoinRequestCount ?? null };
  },

  'group.open-window': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    sameAccount();
    await maker().openSessionInNewWindow('/bots/groups/' + encodeURIComponent(group.id));
    return { opened: group.id };
  },
  'group.set-pinned': async ({ groupId, pinned }) => {
    const sameAccount = pinAccount();
    const ownerId = owner();
    sameAccount();
    const group = await load(groupId);
    if (!pinned) requireApplied(unpinBotGroup(ownerId, groupId));
    else if (!readPinnedBotGroups(ownerId)[groupId]) {
      requireActive(group);
      if (group.dissolvedAt) throw new AppActionError('GROUP_DISSOLVED', '这个群已经解散。');
      sameAccount();
      const bots = [...await ensureBotProfilesLoaded(), ...cloudRemoteBots(getCompanionCloudSnapshot(), readRemoteBots())];
      requireApplied(pinBotGroup(ownerId, groupId, bots.map(bot => bot.pinnedAt)));
    }
    sameAccount();
    return { groupId, name: group.name, pinned: Boolean(readPinnedBotGroups(ownerId)[groupId]) };
  },
  'group.set-archived': async ({ groupId, archived }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadManaged(groupId);
    sameAccount();
    if (Boolean(group.archived) !== archived) await manage(group, { type: 'archive', archived, expectedRevision: revisionOf(group) });
    sameAccount();
    return view(await settled(groupId, next => Boolean(next.archived) === archived));
  },
  'group.set-hidden-here': async ({ groupId, hidden }) => {
    const sameAccount = pinAccount();
    const ownerId = owner();
    const ids = readLocallyHiddenBotGroupIds(ownerId);
    sameAccount();
    if (hidden) await load(groupId);
    if (ids.includes(groupId) !== hidden) {
      sameAccount();
      requireApplied(writeLocallyHiddenBotGroupIds(ownerId, hidden ? [...ids, groupId] : ids.filter(id => id !== groupId)));
    }
    sameAccount();
    return { groupId, hiddenHere: readLocallyHiddenBotGroupIds(ownerId).includes(groupId) };
  },
  'group.hide-everywhere': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    requireSupport(group.serverBacked && group.supportsListRemoval);
    sameAccount();
    const { listState } = await manage(group, { type: 'hide' });
    requireApplied(listState?.hidden === true);
    return { groupId, name: group.name, hiddenOnAllDevices: true };
  },
  'group.restore-hidden': async ({ groupId }) => {
    const sameAccount = pinAccount();
    const api = server().hiddenGroups ?? unavailable();
    sameAccount();
    const row = (await hiddenEverywhere()).find(group => group.id === groupId);
    if (!row) throw new AppActionError('GROUP_NOT_FOUND', '已移除的群里没有这一个。');
    try {
      sameAccount();
      accepted(await api({ type: 'restore', id: row.id, revision: row.revision }));
    } catch (error) {
      const code = error instanceof AppActionError ? error.code : extractIpcError(error)?.code;
      if (code !== 'RESULT_UNKNOWN') throw error;
    }
    sameAccount();
    requireApplied(!(await hiddenEverywhere()).some(group => group.id === groupId));
    sameAccount();
    refreshBotGroups();
    return { groupId, name: row.name, hiddenOnAllDevices: false };
  },
  'group.leave': async ({ groupId, transferTo }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    const membership = chatGroupMembership(group);
    const self = selfOf(group);
    if (membership.mustDissolveToLeave) throw new AppActionError('DISSOLVE_REQUIRED', '群里没有可以接手的人，只能解散群聊。');
    if (membership.mustTransferToLeave && !membership.transferCandidates.some(candidate => candidate.actorId === transferTo)) {
      sameAccount();
      throw new AppActionError('OWNER_TRANSFER_REQUIRED',
        `你是唯一的群主，请先指定接手的人：${membership.transferCandidates.map(candidate => `${candidate.name}（${candidate.actorId}）`).slice(0, 20).join('、')}`);
    }
    if (!membership.mustTransferToLeave && !membership.canLeave) unavailable('当前不能退出这个群。');
    sameAccount();
    await manage(group, { type: 'member', actorId: self.actorId, action: 'leave',
      ...(membership.mustTransferToLeave ? { transferToActorId: transferTo } : {}) });
    return { groupId, name: group.name, left: true };
  },
  'group.dissolve': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireSupport(group.supportsDissolve);
    if (!chatGroupMembership(group).owner) throw new AppActionError('GROUP_OWNER_REQUIRED', '只有群主可以解散群聊。');
    sameAccount();
    await manage(group, { type: 'dissolve', expectedRevision: revisionOf(group) });
    return { groupId, name: group.name, dissolved: true };
  },

  'group.delete-message': async ({ groupId, messageId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireSupport(group.supportsMessageDelete);
    sameAccount();
    await manage(group, { type: 'deleteMessage', messageId });
    return { groupId, messageId, deleted: true };
  },
  'group.lock-topic': async ({ groupId, messageId, locked }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireSupport(group.supportsTopicLock);
    sameAccount();
    await manage(group, { type: 'lockTopic', messageId, locked });
    return { groupId, messageId, locked };
  },
  'group.rename-topic': async ({ groupId, messageId, title }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    requireSupport(group.supportsTopicRename);
    sameAccount();
    await manage(group, { type: 'renameTopic', messageId, title });
    return { groupId, messageId, title };
  },
  'group.follow-topic': async ({ groupId, messageId, following }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await loadShared(groupId);
    sameAccount();
    const result = accepted(await server().followThread({ groupId: group.id, rootId: messageId, following }));
    requireApplied(result.following === following);
    return { groupId, messageId, following: result.following };
  },

  'group.read-plans': async ({ groupId }) => plansView(await load(groupId)),
  'group.run-plan': async ({ groupId, planId, command }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await planIn(groupId, planId);
    sameAccount();
    accepted(await runBotGroupPlanAction(command, { groupId, planId }));
    sameAccount();
    return { requested: command, ...plansView(await load(groupId)) };
  },
  'group.edit-plan-step': async ({ groupId, planId, position, command, companionId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { group, plan } = await planIn(groupId, planId);
    const step = plan.steps.find(candidate => candidate.position === position);
    if (!step) throw new AppActionError('STEP_NOT_FOUND', '分工里没有这一步。');
    if (command === 'reassign' && !group.members.some(member => member.botId === companionId && member.actorKind !== 'human')) {
      throw new AppActionError('MEMBER_NOT_FOUND', '请指定群里的一位伙伴来做这一步。');
    }
    sameAccount();
    accepted(await editBotGroupPlanStep({ groupId, planId, position, action: command,
      ...(command === 'skip' ? { executionId: step.executionId } : {}), ...(command === 'reassign' ? { botId: companionId } : {}) }));
    sameAccount();
    return plansView(await load(groupId));
  },
  'group.set-plan-auto-continue': async ({ groupId, enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    const own = group.plans.filter(plan => plan.autoContinue !== undefined).map(plan => plan.id);
    if (group.archived || !own.length) unavailable('群里没有从这台电脑开始、可以自动继续的分工。');
    sameAccount();
    accepted(await setBotGroupAutoContinue(groupId, enabled));
    sameAccount();
    return plansView(await settled(groupId, next => next.plans.every(plan => !own.includes(plan.id) || plan.autoContinue === enabled)));
  },
  'group.continue-round': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    await load(groupId);
    sameAccount();
    accepted(await maker().continueBotGroupRound(groupId));
    return { groupId, status: 'requested' };
  },
  'group.stop-round': async ({ groupId, everyone }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    if (everyone && group.canStopAll !== true) throw new AppActionError('STOP_ALL_NOT_ALLOWED', '你只能停止自己发起的。');
    sameAccount();
    accepted(await (everyone ? maker().stopBotGroupRound(groupId, 'all') : maker().stopBotGroupRound(groupId)));
    return { groupId, status: 'stop-requested' };
  },

  'group.set-local-members': async ({ groupId, companionIds }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    if (group.serverBacked) unavailable('这个群请用 group.add-companion 和 group.remove-member。');
    sameAccount();
    const known = new Set([...(await ensureBotProfilesLoaded()).map(bot => bot.id), ...group.members.map(member => member.botId)]);
    if (companionIds.some(id => !known.has(id))) throw new AppActionError('BOT_NOT_FOUND', '没有找到其中的某位伙伴。');
    const generation = getDataOwnerGeneration();
    sameAccount();
    const result = await maker().setBotGroupMembers({ groupId, botIds: [...new Set(companionIds)] });
    sameAccount();
    accepted(isDataOwnerGenerationCurrent(generation) ? result : null);
    sameAccount();
    refreshBotGroups();
    sameAccount();
    return readGroup(groupId);
  },
  'group.delete-local': async ({ groupId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const group = await load(groupId);
    if (group.serverBacked) unavailable('这个群请用 group.leave 或 group.dissolve。');
    const generation = getDataOwnerGeneration();
    sameAccount();
    const result = await maker().deleteBotGroup(groupId);
    sameAccount();
    accepted(isDataOwnerGenerationCurrent(generation) ? result : null);
    sameAccount();
    refreshBotGroups();
    return { groupId, name: group.name, deleted: true };
  },
};

async function previewInvite(link: string) {
  if (!isChatInviteLink(link)) throw new AppActionError('INVALID_INVITE', '请给出有效的入群邀请链接。');
  const { ok: _ok, ...preview } = accepted(await server().previewInvite({ link }));
  return preview;
}
