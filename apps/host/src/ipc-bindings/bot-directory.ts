import type { BotGroupListResult, BotGroupSummary } from '@cindy/maker-shared/botGroupChat';
import type { createHostGroupEntry } from '../agent/group-entry.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';

type ReadGroups = ReturnType<typeof createHostGroupEntry>['listDesktopGroups'];
type Groups = Extract<Awaited<ReturnType<ReadGroups>>, { ok: true }>;
type Failure = Extract<BotGroupListResult, { ok: false }>;
type Group = Groups['groups'][number] & Pick<BotGroupSummary, 'incomingMessageIds'>;
type LastMessage = NonNullable<Group['lastMessage']>;
type Member = Group['members'][number];
type UnionKeys<T> = T extends unknown ? keyof T : never;
type MemberValue<K, T = Member> = T extends unknown ? K extends keyof T ? T[K] : undefined : never;
type MemberFields = {
  [K in UnionKeys<Member>]: undefined extends MemberValue<K> ? 'optional' : 'required';
};

export interface BotDirectoryDeps {
  hiddenChatGroups(input: unknown, ctx: HostIpcHandlerContext): ReturnType<ReturnType<typeof createHostGroupEntry>['hiddenChatGroups']> | undefined;
  readDesktopGroups(): ReturnType<ReadGroups> | undefined;
}

const DIRECTORY_FIELDS = {
  'maker:chat-server:hiddenGroups': {
    'result|0': { ok: 'required', groups: 'required' },
    'result|0.groups[]': { id: 'required', name: 'required', revision: 'required' },
    'result|1': { ok: 'required', errorCode: 'required', retryAt: 'optional' },
  },
  'maker:bot-group:list': {
    'result|0': { ok: 'required', groups: 'required' } satisfies ResultFields<Groups>,
    'result|1': {
      ok: 'required', errorCode: 'required', message: 'required', retryAt: 'optional', retryAfterMs: 'optional', slowmodeScope: 'optional',
    } satisfies ResultFields<Failure>,
    'result|0.groups[]': {
      conversationKind: 'required',
      serverBacked: 'required',
      supportsPersonalMentionHistory: 'required',
      supportsGroupLeave: 'required',
      supportsDissolve: 'required',
      supportsListRemoval: 'required',
      supportsMemberAvatar: 'required',
      supportsGroupAvatar: 'optional',
      avatarUrl: 'optional',
      supportsMessageReaders: 'optional',
      supportsNotificationSettings: 'required',
      notificationMode: 'optional',
      notificationModeInherited: 'optional',
      supportsMemberInvites: 'required',
      allowMemberInvites: 'required',
      supportsMemberMentionAll: 'required',
      allowMemberMentionAll: 'required',
      supportsMentionAudiences: 'required',
      allowMentionAllBots: 'required',
      dissolvedAt: 'required',
      archived: 'required',
      selfActorId: 'required',
      topic: 'required',
      description: 'required',
      revision: 'required',
      canInvite: 'required',
      publicAddress: 'optional',
      independentReplies: 'optional',
      id: 'required',
      name: 'required',
      orgName: 'optional',
      external: 'optional',
      replyMode: 'required',
      speakingMode: 'required',
      members: 'required',
      organizerBotId: 'required',
      supportsGroupAssistant: 'optional',
      assistantEnabled: 'optional',
      supportsBotReplyInThread: 'optional',
      botReplyInThread: 'optional',
      supportsTopicMode: 'optional',
      chatMode: 'optional',
      topicPostPermission: 'optional',
      chatModeChangedSeq: 'optional',
      supportsMessageDelete: 'optional',
      supportsSlowmode: 'optional',
      slowmodeSeconds: 'optional',
      topicPostSlowmodeSeconds: 'optional',
      supportsTopicLock: 'optional',
      supportsTopicRename: 'optional',
      supportsJoinControl: 'optional',
      joinScope: 'optional',
      joinVerification: 'optional',
      memberInvitePermission: 'optional',
      botInvitePermission: 'optional',
      canInviteBots: 'optional',
      pendingJoinRequestCount: 'optional',
      orgPolicyLocks: 'optional',
      lastMessage: 'required',
      lastReplyAt: 'required',
      incomingMessageTimes: 'required',
      incomingMessageIds: 'optional',
      unreadEventsTruncated: 'optional',
      unreadReadPositions: 'optional',
      unreadEvents: 'optional',
      serverUnread: 'optional',
      createdAt: 'required',
      updatedAt: 'required',
      teammateActivity: 'optional',
      assistantSessionIds: 'optional',
      projectDir: 'required',
      speakingBotIds: 'required',
      planningBotId: 'required',
      openPlan: 'required',
    } satisfies ResultFields<Group>,
    'result|0.groups[].members[]': {
      botId: 'required',
      actorId: 'required',
      actorKind: 'required',
      name: 'required',
      displayName: 'required',
      nickname: 'required',
      orgName: 'optional',
      department: 'optional',
      departmentPath: 'optional',
      external: 'optional',
      showOrgName: 'optional',
      role: 'required',
      isSelf: 'required',
      isOwned: 'required',
      assistant: 'optional',
      ownerActorId: 'optional',
      ownerName: 'optional',
      homeDeviceId: 'optional',
      guestAccess: 'optional',
      accessRevision: 'optional',
      avatarUrl: 'required',
      groupAvatar: 'optional',
      defaultAvatarUrl: 'optional',
      avatar: 'required',
      avatarColor: 'required',
      status: 'required',
    } satisfies MemberFields,
    'result|0.groups[].orgPolicyLocks': {
      joinScope: 'optional',
      minExternalVerification: 'optional',
      disallowPublicAddress: 'optional',
    } satisfies ResultFields<NonNullable<Group['orgPolicyLocks']>>,
    'result|0.groups[].lastMessage': {
      messageId: 'required', threadRootId: 'required', isSelf: 'required', authorKind: 'required',
      authorName: 'required', noticeCode: 'optional', preview: 'required', createdAt: 'required',
      threadShare: 'optional', task: 'optional',
    } satisfies ResultFields<Omit<LastMessage, 'noticeCode'> & Partial<Pick<LastMessage, 'noticeCode'>>>,
    'result|0.groups[].unreadReadPositions[]': {
      root: 'required', seq: 'required',
    } satisfies ResultFields<NonNullable<Group['unreadReadPositions']>[number]>,
    'result|0.groups[].unreadEvents[]': {
      id: 'required', seq: 'optional', root: 'required', mentioned: 'required', listed: 'required',
    } satisfies ResultFields<NonNullable<Group['unreadEvents']>[number]>,
    'result|0.groups[].serverUnread': {
      count: 'required', mentioned: 'required',
    } satisfies ResultFields<NonNullable<Group['serverUnread']>>,
    'result|0.groups[].teammateActivity': {
      phase: 'required',
    } satisfies ResultFields<NonNullable<Group['teammateActivity']>>,
  },
} as const;

const {
  'result|0.groups[].unreadReadPositions[]': _positions,
  'result|0.groups[].unreadEvents[]': _events,
  'result|0.groups[]': groupFields,
  ...commonFields
} = DIRECTORY_FIELDS['maker:bot-group:list'];

function legacyGroup<T extends Partial<Record<'incomingMessageIds' | 'unreadEventsTruncated' | 'unreadReadPositions' | 'unreadEvents', unknown>>>(
  { incomingMessageIds: _ids, unreadEventsTruncated: _truncated, unreadReadPositions: _reads, unreadEvents: _events, ...group }: T,
) {
  return group;
}

export const BOT_DIRECTORY_RESULT_FIELDS = {
  ...DIRECTORY_FIELDS,
  'maker:bot-group:list:v2': DIRECTORY_FIELDS['maker:bot-group:list'],
  'maker:bot-group:list': { ...commonFields, 'result|0.groups[]': legacyGroup(groupFields) },
} as const;

export function botDirectoryIpcBindings(deps: BotDirectoryDeps): Record<string, HostIpcBinding> {
  const list = async (): Promise<BotGroupListResult> => await deps.readDesktopGroups()
    ?? { ok: false, errorCode: 'HOST_NOT_READY', message: 'HOST_NOT_READY' };
  return {
    'maker:chat-server:hiddenGroups': async ([action], ctx) => await deps.hiddenChatGroups(action, ctx)
      ?? { ok: false, errorCode: 'HOST_NOT_READY' },
    'maker:bot-group:list:v2': list,
    'maker:bot-group:list': async () => {
      const result = await list();
      return result.ok ? { ...result, groups: result.groups.map(legacyGroup) } : result;
    },
  };
}
