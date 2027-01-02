import { describe, expect, it } from 'vitest';
import {
  interleaveBotGroupWork,
  botGroupBodyParts,
  botGroupComposerPlanState,
  botGroupErrorVariant,
  botGroupNoticeVariant,
  botGroupPlanFollowUp,
  botGroupPlanStepState,
  botGroupMentionMemberRoleBadge,
  botGroupMentionOptions,
  botGroupRichAnswerMentions,
  canMentionAllInBotGroup,
  collectBotGroupMentionContextIds,
  groupShareSpeaker,
  sortBotGroupMentionCandidates,
  canSkipBotGroupPlanStep,
  isBotGroupDivisionBlocked,
  mergeBotGroupMessages,
  groupOwnBotGroupMessageFailures,
  projectBotGroupExecutionFailures,
  botGroupExecutionFailureBatches,
  botGroupSidebarPlanPreview,
  chatGroupHumanDisplayName,
  chatGroupMentionRoster,
  chatGroupMemberName,
  chatGroupOwnedCompanionLabels,
  chatGroupQualifiedMemberName,
  chatGroupMembership,
  groupAssistantComputerOptions,
  chatGroupOwnerName,
  sortBotGroupMembers,
  botGroupNewMessageCount,
  findFirstUnreadBotGroupMessageId,
  hasUnreadBotGroupMessages,
  botGroupActivityAt,
  collapseBotGroupMemberJoined,
  botGroupListMessage,
  readBotGroupListMessagePage,
  type BotGroupListCandidate,
  botGroupListTaskTitle,
  botGroupCodeRefLabel,
  describeBotGroupThreadRootFallback,
  extractBotGroupThreadCodeRefsFromMessages,
  filterBotGroupThreads,
  formatBotGroupThreadRootTitle,
  hasActionableGroupThreads,
  isBotGroupThreadActionable,
  botGroupThreadPreview,
  runningBotGroupThreadIds,
  includeRunningThreadRoots,
  isBotGroupThreadMine,
  pickBotGroupThreadDisplayRefs,
} from '../botGroupPresentation.js';
import { buildBotGroupQuoteCard } from '../botGroupQuote.js';
import { createBotGroupMemberSearch, createBotGroupMentionSearch } from '../botGroupMemberSearch.js';
import { buildBotGroupLiveTaskCard } from '../botGroupTask.js';
import { createBotLanePermissionPolicy } from '../botGroupChat.js';
import {
  ambiguousBotGroupMentionLabels, BOT_GROUP_BROADCAST_MENTION_LABELS, resolveBotGroupMentions,
  splitBotGroupRelaySteps, stripLeadingBotGroupMentions,
} from '../botGroupMentions.js';
import { activeBotGroupSlowmodeSeconds, botGroupDeletedThreadRootIds, botGroupMessageHeadline, botGroupThreadMentionReads, botGroupThreadMutationSignature, botGroupThreadReadSignature, buildBotGroupChatModeChangeCard, canDeleteBotGroupMessage, canLockBotGroupTopic, canPostNewBotGroupTopic, canRenameBotGroupTopic, chatGroupTalkRouteKey, computeBotGroupSlowmodeCooldownMs, groupLaneOfRouteKey, isBotGroupSlowmodeExempt, isBotGroupThreadShareAllowed, isChatOnlyGroupLane, limitBotGroupTopicTitleEdit, mergeBotGroupLiveThreadOverlay, mergeBotGroupServerThreadHeadPage, normalizeBotGroupSlowmodeSeconds, normalizeBotGroupTopicTitle, reconcileBotGroupSlowmodeInterval, readBotGroupChatModeChangeEvent, resolveBotGroupEffectiveThreadRootId, resolveBotGroupTimelineEntryModes, BOT_GROUP_RUNTIME_FAILURE_CODES, BOT_GROUP_SLOWMODE_MAX_SECONDS, BOT_GROUP_TOPIC_TITLE_MAX_CHARS, readBotGroupExecutionFailure, type BotGroupErrorCode, type BotGroupExecutionFailureView, type BotGroupMemberView, type BotGroupMessageView, type BotGroupNoticeCode, type BotGroupOpenPlanSummary, type BotGroupPlanStepStatus, type BotGroupPlanView, type BotGroupSummary, type BotGroupThreadSummary } from '../botGroupChat.js';

it('keeps plugin IM permissions in the policy used by the inline database worker', () => {
  const { effectiveBotLanePermissionMode } = createBotLanePermissionPolicy();
  const guest = `im:plugin:0123456789ab:guest:${'0'.repeat(64)}`;
  const paired = `im:plugin:0123456789ab:owner:${'1'.repeat(64)}`;
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'channel', guest)).toBe('ask');
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'channel', `${paired}:ask`)).toBe('ask');
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'channel', `${paired}:auto`)).toBe('auto');
  expect(effectiveBotLanePermissionMode('ask', 'channel', `${paired}:auto`)).toBe('ask');
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'channel', paired)).toBe('bypassPermissions');
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:sample:access:tools:1:policy:ro')).toBe('ask');
  expect(effectiveBotLanePermissionMode('bypassPermissions', 'group', 'group:sample:access:tools:1:policy:auto')).toBe('auto');
});

it('labels eligible group computers from the directory without changing their routing IDs', () => {
  const computers = ['c', 'a', 'b'].map(id => ({ id, name: id }));
  const directory = [{ deviceId: 'b', name: 'Studio' }, { deviceId: 'other', name: 'Laptop' }];
  const expected = [
    { id: 'c', name: 'Computer (2)', isSelf: false, online: null },
    { id: 'a', name: 'Computer (1)', isSelf: false, online: null },
    { id: 'b', name: 'Studio', isSelf: false, online: null },
  ];
  expect(groupAssistantComputerOptions(computers, directory, 'Computer')).toEqual(expected);
  expect(groupAssistantComputerOptions(computers.reverse(), directory, 'Computer')).toEqual(expected.reverse());
});

it('filters retired computers, keeps selected/self fallback, disambiguates remaining names, and sorts self and online first', () => {
  const computers = [
    { id: 'old-studio', name: 'DashdeMac-Studio.local' },
    { id: 'offline-mbp', name: 'Dashs-MacBook-Pro.local' },
    { id: 'online-mbp', name: 'Dashs-MacBook-Pro.local' },
    { id: 'self-studio', name: 'DashdeMac-Studio.local' },
    { id: 'retired-selected', name: 'Old VM' },
  ];
  const directory = [
    { deviceId: 'offline-mbp', name: 'Work MBP', online: false, isSelf: false },
    { deviceId: 'online-mbp', name: 'Work MBP', online: true, isSelf: false },
    { deviceId: 'self-studio', name: 'Dash Studio', online: true, isSelf: true },
  ];
  const registeredIds = new Set(directory.map(device => device.deviceId));

  expect(groupAssistantComputerOptions(computers, directory, 'Computer', {
    registeredIds,
    selectedId: 'retired-selected',
  })).toEqual([
    { id: 'self-studio', name: 'Dash Studio', isSelf: true, online: true },
    { id: 'online-mbp', name: 'Work MBP (2)', isSelf: false, online: true },
    { id: 'retired-selected', name: 'Old VM', isSelf: false, online: null },
    { id: 'offline-mbp', name: 'Work MBP (1)', isSelf: false, online: false },
  ]);

  const whileLoading = groupAssistantComputerOptions(computers, null, 'Computer', {
    registeredIds: null,
    selfDeviceId: 'self-studio',
  });
  expect(whileLoading?.map(item => [item.id, item.isSelf])).toEqual([
    ['self-studio', true],
    ['old-studio', false],
    ['offline-mbp', false],
    ['online-mbp', false],
    ['retired-selected', false],
  ]);

  expect(groupAssistantComputerOptions([{ id: 'legacy', name: 'Legacy' }], [], 'Computer', {
    registeredIds: new Set(['unrelated']),
  })).toEqual([{ id: 'legacy', name: 'Legacy', isSelf: false, online: null }]);
});

it('keeps group-share names plain and marks only buddy or delegated replies', () => {
  const human = { authorKind: 'user', authorName: 'Lin' } as const;
  const buddy = { authorKind: 'bot', authorName: 'Cindy' } as const;
  expect(groupShareSpeaker(human, { actorKind: 'human', name: 'Lin · Studio', orgName: 'Studio', showOrgName: true }))
    .toEqual({ name: 'Lin', isBuddy: false });
  expect(groupShareSpeaker(human, { name: 'Lin', displayName: 'Lin', nickname: 'Xia' }))
    .toEqual({ name: 'Xia', isBuddy: false });
  expect(groupShareSpeaker(buddy, { actorKind: 'bot', name: 'Cindy (Lin)', ownerName: 'Lin' }))
    .toEqual({ name: 'Cindy', isBuddy: true });
  expect(groupShareSpeaker(buddy, { actorKind: 'integration', name: 'Inbox' })).toEqual({ name: 'Inbox', isBuddy: false });
  expect(groupShareSpeaker(human, undefined, { name: 'Lin' })).toEqual({ name: 'Lin', isBuddy: true });
});

describe('group list activity', () => {
  it('keeps creation as a floor without treating settings edits as activity', () => {
    const group = { createdAt: 20, updatedAt: 100, lastMessage: null };
    expect(botGroupActivityAt(group)).toBe(20);
    expect(botGroupActivityAt({ ...group, lastMessage: { createdAt: 10 } })).toBe(20);
    expect(botGroupActivityAt({ ...group, lastMessage: { createdAt: 30 } })).toBe(30);
    expect(botGroupActivityAt({ createdAt: NaN, lastMessage: { createdAt: 30 } })).toBe(30);
    expect(botGroupActivityAt({ createdAt: 20, lastMessage: { createdAt: NaN } })).toBe(20);
  });

  it('quotes the newest thing said to the group, never topic replies, task progress or private notices', () => {
    const human = { seq: '9007199254740992', deleted: false, threadRootId: null, author: { kind: 'human' },
      content: [{ type: 'text', text: '周五前能合吗' }] };
    const at = (seq: number, extra: object) => ({ ...human, seq: String(9007199254740992n + BigInt(seq)), author: { kind: 'bot' }, ...extra });
    const notSaid = {
      topicReply: at(1, { threadRootId: 'card', content: [{ type: 'text', text: "Bobo hasn't answered about the Firebase setup yet" }] }),
      workRecordOnly: at(2, { content: [{ type: 'card', namespace: 'cindy.work-record', schemaRevision: 1, fallback: '',
        data: { groupId: 'g', executionId: 'e', sessionId: 's', clientId: 'c' } }] }),
      capabilityNotice: at(3, { content: [{ type: 'card', namespace: 'cindy.capability-notice', schemaRevision: 1, fallback: '附件下载失败',
        data: { code: 'ATTACHMENTS_DOWNLOAD_FAILED' } }] }),
      assistantNotice: at(4, { origin: 'bot', content: [{ type: 'card', namespace: 'cindy.group-assistant', schemaRevision: 1, fallback: 'x',
        data: { type: 'executor_unavailable', requesterId: 'someone-else' } }] }),
      replyFailed: at(5, { origin: 'integration', content: [{ type: 'card', namespace: 'cindy.group-notice', schemaRevision: 1,
        fallback: '阿布 没有回复成功', data: { noticeCode: 'member-failed' } }] }),
      deleted: at(6, { deleted: true }),
    };
    for (const [name, message] of Object.entries(notSaid)) {
      expect(botGroupListMessage(Object.freeze([human, message])), name).toBe(human);
    }
    const task = at(7, { content: [{ type: 'card', namespace: 'cindy.task', schemaRevision: 2, fallback: '[任务] 修登录 · 进行中 · English progress',
      data: { taskId: 'task-1', deviceId: null, title: '修登录', state: 'running', requesterName: '小满', botName: '阿布' } }] });
    const joined = at(8, { origin: 'system', author: { kind: 'system' }, content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1,
      fallback: 'Taylor joined the group', data: { type: 'member.joined', actorId: 'a', displayName: 'Taylor' } }] });
    expect(botGroupListMessage([human, task, notSaid.topicReply])).toBe(task);
    expect(botGroupListTaskTitle(task)).toBe('修登录');
    expect(botGroupListMessage([task, joined, notSaid.replyFailed])).toBe(task);
    expect(botGroupListMessage([joined])).toBeUndefined();
    expect(botGroupListMessage(Object.values(notSaid))).toBeUndefined();
    expect(botGroupListMessage([])).toBeUndefined();
  });

  it('pages past consecutive join notices and stops after the bounded page cap', async () => {
    const joinedAt = (seq: number) => ({
      seq: String(seq), deleted: false, threadRootId: null, origin: 'system', author: { kind: 'system' },
      content: [{ type: 'card', namespace: 'cindy.membership', schemaRevision: 1, fallback: 'Taylor joined', data: { type: 'member.joined' } }],
    });
    const spoken = { seq: '10', deleted: false, threadRootId: null, author: { kind: 'human' }, content: [{ type: 'text', text: '早安' }] };
    const calls: string[] = [];
    const found = await readBotGroupListMessagePage<BotGroupListCandidate>(async query => {
      calls.push(query.toString());
      if (!query.get('before')) return Array.from({ length: 20 }, (_, i) => joinedAt(100 - i));
      return [spoken];
    });
    expect(calls).toEqual(['limit=20', 'limit=20&before=81']);
    expect(found).toEqual([spoken]);

    let pagesRead = 0;
    const capped = await readBotGroupListMessagePage(async query => {
      pagesRead += 1;
      const start = query.get('before') ? Number(query.get('before')) - 1 : 300;
      return Array.from({ length: 20 }, (_, i) => joinedAt(start - i));
    });
    expect(pagesRead).toBe(10);
    expect(capped).toEqual([]);
  });
});

it('counts only new messages from other people and companions below the observed tail', () => {
  const message = { id: 'new', sequence: 11, kind: 'message', authorKind: 'bot' } as BotGroupMessageView;
  const messages = [message, message, { ...message, id: 'human', isSelf: false, authorKind: 'user' as const },
    { ...message, id: 'history', sequence: 2 }, { ...message, id: 'mine', isSelf: true },
    { ...message, id: 'removed', deleted: true }, { ...message, id: 'thread', threadRootId: 'root' },
    { ...message, id: 'system', authorKind: 'system' as const }];
  expect(botGroupNewMessageCount(messages, null)).toBe(0);
  expect(botGroupNewMessageCount(messages, 10)).toBe(2);
  expect(botGroupNewMessageCount(messages, 11)).toBe(0);
  expect(botGroupNewMessageCount(messages, 10, 'root')).toBe(1);
  expect(botGroupNewMessageCount([
    { ...message, id: 'history', sequence: 1, serverSequence: '9007199254740991' },
    { ...message, id: 'read', sequence: 2, serverSequence: '9007199254740992' },
    { ...message, id: 'arrival', sequence: 3, serverSequence: '9007199254740993' },
  ], '9007199254740992')).toBe(1);
});

it.each([undefined, 'root'])('counts delayed capability notices in their lane (%s)', threadRootId => {
  const notice = { id: 'capability', sequence: 11, kind: 'notice', authorKind: 'bot',
    capabilityNoticeCode: 'GROUP_AUTHORIZATION_REQUIRED', threadRootId } as BotGroupMessageView;
  expect(botGroupNewMessageCount([notice, notice], 10, threadRootId)).toBe(1);
  expect(botGroupNewMessageCount([notice], 11, threadRootId)).toBe(0);
  expect(botGroupNewMessageCount([notice], null, threadRootId)).toBe(0);
  const excluded = [
    { ...notice, deleted: true }, { ...notice, isSelf: true },
    { ...notice, authorKind: 'system' }, { ...notice, authorKind: 'user', isSelf: false },
    { ...notice, capabilityNoticeCode: undefined }, { ...notice, capabilityNoticeCode: 'UNKNOWN' },
    { ...notice, threadRootId: threadRootId ? undefined : 'other' },
  ] as BotGroupMessageView[];
  expect(botGroupNewMessageCount(excluded, 10, threadRootId)).toBe(0);
});

describe('group main timeline unread boundary', () => {
  const row = (id: string, sequence: number, overrides: Partial<BotGroupMessageView> & { pending?: boolean } = {}) => ({
    id, sequence, kind: 'message' as const, authorKind: 'bot' as const, authorBotId: 'mimi', authorName: 'Mimi',
    content: id, mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [],
    createdAt: sequence * 1000, ...overrides,
  });

  it('finds the first incoming message after a sequence or time boundary only when earlier real messages exist', () => {
    const messages = [
      row('sys', 1, { kind: 'notice', authorKind: 'system' }),
      row('read', 2, { authorKind: 'user', isSelf: true, createdAt: 2000 }),
      row('deleted', 3, { deleted: true, createdAt: 3000 }),
      row('mine', 4, { authorKind: 'user', isSelf: true, createdAt: 4000 }),
      row('first-unread', 5, { authorKind: 'user', isSelf: false, createdAt: 5000 }),
      row('second-unread', 6, { createdAt: 6000 }),
    ];
    expect(hasUnreadBotGroupMessages(messages, { kind: 'sequence', sequence: '2', throughSequence: 6n })).toBe(true);
    expect(findFirstUnreadBotGroupMessageId(messages, { kind: 'sequence', sequence: '2', throughSequence: 6n })).toBe('first-unread');
    expect(findFirstUnreadBotGroupMessageId(messages, { kind: 'time', at: 2000, throughSequence: 6n })).toBe('first-unread');
    expect(findFirstUnreadBotGroupMessageId(messages, { kind: 'sequence', sequence: '6', throughSequence: 6n })).toBeNull();
    expect(findFirstUnreadBotGroupMessageId(messages, null)).toBeNull();
  });

  it('omits the divider when no earlier real message sits above the first unread row', () => {
    const onlyUnread = [
      row('sys', 1, { kind: 'notice', authorKind: 'system' }),
      row('u1', 2, { createdAt: 2000 }),
      row('u2', 3, { createdAt: 3000 }),
    ];
    expect(hasUnreadBotGroupMessages(onlyUnread, { kind: 'sequence', sequence: '0', throughSequence: 3n })).toBe(true);
    expect(findFirstUnreadBotGroupMessageId(onlyUnread, { kind: 'sequence', sequence: '0', throughSequence: 3n })).toBeNull();

    const withEarlier = [row('old', 1, { createdAt: 1000 }), row('u1', 2, { createdAt: 2000 })];
    expect(findFirstUnreadBotGroupMessageId(withEarlier, { kind: 'sequence', sequence: '1', throughSequence: 2n })).toBe('u1');
  });

  it('supports BigInt server sequences, plan cards, capability notices, and ignores pending/thread/malformed inputs', () => {
    const messages = [
      row('read', 1, { serverSequence: '9007199254740992' }),
      row('thread-reply', 2, { serverSequence: '9007199254740993', threadRootId: 'read' }),
      row('optimistic', 3, { serverSequence: '9007199254740994', pending: true }),
      row('plan', 4, { serverSequence: '9007199254740995', kind: 'plan', planId: 'p1' }),
    ];
    expect(findFirstUnreadBotGroupMessageId(messages, { kind: 'sequence', sequence: '9007199254740992', throughSequence: 9007199254740995n })).toBe('plan');
    expect(findFirstUnreadBotGroupMessageId(messages, { kind: 'sequence', sequence: 'not-a-seq', throughSequence: 9007199254740995n })).toBeNull();
    const withCapability = [
      row('read', 1),
      row('cap', 2, { kind: 'notice', authorKind: 'bot', capabilityNoticeCode: 'GROUP_AUTHORIZATION_REQUIRED' }),
    ];
    expect(findFirstUnreadBotGroupMessageId(withCapability, { kind: 'sequence', sequence: '1', throughSequence: 2n })).toBe('cap');
  });
});

describe('server group membership affordances', () => {
  const self = { actorId: 'self', isSelf: true, isOwned: true, role: 'member' } as BotGroupMemberView;
  const ownBot = { actorId: 'own-bot', actorKind: 'bot', isOwned: true, role: 'owner' } as BotGroupMemberView;
  const otherOwner = { actorId: 'other-owner', isOwned: false, role: 'owner' } as BotGroupMemberView;
  it.each([
    { members: [self, otherOwner], owner: false, manager: false, canLeave: true },
    { members: [{ ...self, role: 'admin' as const }, otherOwner], owner: false, manager: true, canLeave: true },
    { members: [{ ...self, role: 'owner' as const }], owner: true, manager: true, canLeave: false },
    { members: [self, ownBot], owner: true, manager: true, canLeave: false },
    { members: [{ ...self, role: 'owner' as const }, ownBot], owner: true, manager: true, canLeave: false },
    { members: [self, ownBot, otherOwner], owner: true, manager: true, canLeave: true },
    { members: [self, ownBot, { ...otherOwner, isOwned: undefined }], owner: true, manager: true, canLeave: false },
    { members: [otherOwner], owner: false, manager: false, canLeave: false },
  ])('projects owner=$owner, manager=$manager, canLeave=$canLeave for $members', ({ members, ...expected }) => {
    expect(chatGroupMembership({ serverBacked: true, members })).toMatchObject(expected);
  });
  it('does not infer a server permission for a legacy local group', () => {
    expect(chatGroupMembership({ members: [self, ownBot] })).toMatchObject({ owner: false, manager: false, canLeave: false });
  });
  it('ranks admins before earliest-joined human members for sole-owner transfer and distinguishes sole-owner dissolve', () => {
    const ownerSelf = { actorId: 'me', actorKind: 'human', isSelf: true, role: 'owner' } as BotGroupMemberView;
    const earlyMember = { actorId: 'u1', actorKind: 'human', isOwned: false, role: 'member' } as BotGroupMemberView;
    const laterAdmin = { actorId: 'u2', actorKind: 'human', isOwned: false, role: 'admin' } as BotGroupMemberView;
    const secondAdmin = { actorId: 'u3', actorKind: 'human', isOwned: false, role: 'admin' } as BotGroupMemberView;
    const bot = { actorId: 'b1', actorKind: 'bot', isOwned: true, role: 'member' } as BotGroupMemberView;
    const withPeers = chatGroupMembership({ serverBacked: true, members: [ownerSelf, bot, earlyMember, laterAdmin, secondAdmin] });
    expect(withPeers.mustTransferToLeave).toBe(true);
    expect(withPeers.mustDissolveToLeave).toBe(false);
    expect(withPeers.transferCandidates.map(member => member.actorId)).toEqual(['u2', 'u3', 'u1']);
    const onlyBots = chatGroupMembership({ serverBacked: true, members: [ownerSelf, bot] });
    expect(onlyBots.mustTransferToLeave).toBe(false);
    expect(onlyBots.mustDissolveToLeave).toBe(true);
    expect(onlyBots.transferCandidates).toEqual([]);
  });
});

describe('execution failures are a projection of the current snapshot', () => {
  it('reconciles all loaded sources in bounded deduplicated requests', () => {
    const ids = Array.from({ length: 251 }, (_, n) => `source-${n}`);
    const batches = botGroupExecutionFailureBatches([...ids, ids[0], ids[250]]);
    expect(batches.map(batch => batch.length)).toEqual([100, 100, 51]);
    expect(batches.flat()).toEqual(ids);
    expect(botGroupExecutionFailureBatches([])).toEqual([]);
  });

  const source = { id: 'source', sequence: 4, kind: 'message', authorKind: 'user', authorBotId: null,
    authorName: 'Owner', content: 'Question', mentions: { all: false, botIds: [] }, noticeCode: null,
    planId: null, files: [], attachments: [], createdAt: 1 } as BotGroupMessageView;
  const failure: BotGroupExecutionFailureView = { executionId: 'run', epoch: 1, sourceMessageId: source.id,
    botId: 'bot', botName: 'Bot', code: 'AUTH_REQUIRED', planId: null };

  it('generates all failures beside the source after merging real pages', () => {
    const pages = mergeBotGroupMessages([source], [{ ...source, id: 'latest', sequence: 100 }]);
    expect(projectBotGroupExecutionFailures(pages, [failure, { ...failure, executionId: 'other' }]).map(item => item.id))
      .toEqual(['source', 'execution-failure:run:1', 'execution-failure:other:1', 'latest']);
    expect(pages.map(item => item.id)).toEqual(['source', 'latest']);
  });

  it('removes an old-page failure when the authorized snapshot clears it', () => {
    const pages = mergeBotGroupMessages([source], [{ ...source, id: 'latest', sequence: 100 }]);
    expect(projectBotGroupExecutionFailures(pages, [failure])).toHaveLength(3);
    expect(projectBotGroupExecutionFailures(pages, []).map(item => item.id)).toEqual(['source', 'latest']);
  });

  it('anchors live work to real history when projected failures update or disappear', () => {
    const pages = [{ ...source, createdAt: 10 },
      { ...source, id: 'request', sequence: 5, createdAt: 30 },
      { ...source, id: 'later', sequence: 6, createdAt: 50 }];
    const work = [{ id: 'work', startedAt: 40 }];
    for (const updatedAt of [100, 200]) {
      const rows = projectBotGroupExecutionFailures(pages, [{ ...failure, updatedAt }]);
      expect(interleaveBotGroupWork(rows, work).map(row => row.value.id))
        .toEqual(['source', 'execution-failure:run:1', 'request', 'work', 'later']);
    }
    expect(interleaveBotGroupWork(projectBotGroupExecutionFailures(pages, []), work).map(row => row.value.id))
      .toEqual(['source', 'request', 'work', 'later']);
  });

  it('does not anchor a notice on a tombstone even if an older server returns that execution', () => {
    const deleted = { ...source, deleted: true };
    expect(projectBotGroupExecutionFailures([deleted], [failure])).toEqual([deleted]);
  });

  it('shows a new epoch and newly failed old source without reloading that message page', () => {
    expect(projectBotGroupExecutionFailures([source], [])).toEqual([source]);
    expect(projectBotGroupExecutionFailures([source], [{ ...failure, epoch: 2, code: 'QUOTA_EXCEEDED' }])[1])
      .toMatchObject({ id: 'execution-failure:run:2', runtimeFailureCode: 'QUOTA_EXCEEDED' });
    const diagnostic = { stage: 'runtime' as const, httpStatus: 400, errorCode: 'context_length_exceeded', summary: 'context too long', recordedAt: 100 };
    expect(projectBotGroupExecutionFailures([source], [{ ...failure, localDiagnostic: diagnostic }])[1])
      .toMatchObject({ runtimeFailureDiagnostic: diagnostic });
    expect(projectBotGroupExecutionFailures([], [failure])).toEqual([]);
  });
});

describe('public failure snapshot decoder', () => {
  const row = { id: 'run', conversation_id: 'room', source_message_id: 'source', bot_id: 'bot', epoch: 2,
    plan_id: 'plan', updated_at: '2026-10-10T00:00:00Z', detail: 'private diagnostic' };
  it('carries the server-owned unclaimed timeout reason through the source notice', () => {
    const failure = readBotGroupExecutionFailure({ ...row, failure_code: 'RUNTIME_TIMEOUT',
      failure_reason: 'unclaimed_timeout' }, 'room')!;
    expect(failure).toHaveProperty('reason', 'unclaimed_timeout');
    const source = { id: 'source', sequence: 1, createdAt: 1, threadRootId: 'thread' } as BotGroupMessageView;
    expect(projectBotGroupExecutionFailures([source], [failure])[1]).toMatchObject({
      runtimeFailureCode: 'RUNTIME_TIMEOUT', runtimeFailureReason: 'unclaimed_timeout', threadRootId: 'thread',
    });
  });
  it.each([
    ['RUNTIME_TIMEOUT', undefined], ['RUNTIME_TIMEOUT', 'private diagnostic'],
    ['AUTH_REQUIRED', 'unclaimed_timeout'], ['future-code', 'unclaimed_timeout'],
  ])('ignores absent, unknown or mismatched reasons (%s, %s)', (code, reason) => {
    const failure = readBotGroupExecutionFailure({ ...row, failure_code: code, failure_reason: reason }, 'room')!;
    expect(failure).not.toHaveProperty('reason');
  });
  it.each(BOT_GROUP_RUNTIME_FAILURE_CODES)('reads a new server snapshot without requiring legacy status: %s', code => {
    const view = readBotGroupExecutionFailure({ ...row, failure_code: code }, 'room');
    expect(view).toEqual({ executionId: 'run', epoch: 2, sourceMessageId: 'source', botId: 'bot', botName: '',
      code, planId: 'plan', updatedAt: Date.parse(row.updated_at) });
    expect(JSON.stringify(view)).not.toContain(row.detail);
  });
  it.each([{ status: 'running' }, { conversation_id: 'foreign' }, { epoch: NaN }, { epoch: -1 }, { source_message_id: null }])(
    'rejects inapplicable or malformed execution rows: %j', invalid => {
      expect(readBotGroupExecutionFailure({ ...row, ...invalid }, 'room')).toBeNull();
    });
  it('uses a fixed fallback for unknown categories and drops invalid timestamps', () => {
    expect(readBotGroupExecutionFailure({ ...row, failure_code: 'private diagnostic', updated_at: 'bad-date' }, 'room'))
      .toEqual({ executionId: 'run', epoch: 2, sourceMessageId: 'source', botId: 'bot', botName: '', code: 'RUNTIME_ERROR', planId: 'plan' });
  });
});

const plan = (overrides: Partial<BotGroupPlanView> = {}): BotGroupPlanView => ({
  id: 'p1', status: 'waiting', organizerBotId: 'a', organizerName: 'A', currentStep: 0, workDir: null, branch: null,
  createdAt: 1, updatedAt: 1,
  steps: [
    { position: 0, botId: 'a', botName: 'A', task: 'one', status: 'done' },
    { position: 1, botId: 'b', botName: 'B', task: 'two', status: 'pending' },
  ],
  ...overrides,
});

describe('sidebar plan activity follows the current step', () => {
  const summary = (
    status: BotGroupOpenPlanSummary['status'],
    currentStepStatus: BotGroupPlanStepStatus | null,
  ): BotGroupSummary => ({
    members: [{ botId: 'a', name: 'A' }],
    planningBotId: null,
    organizerBotId: 'a',
    openPlan: {
      id: 'p1', status, currentStep: 0, stepCount: 2, currentBotName: 'A', currentStepStatus,
    },
  } as BotGroupSummary);

  it.each([
    ['running', 'running', { kind: 'running', botName: 'A', step: 1, total: 2 }],
    ['running', 'done', { kind: 'step-done', botName: 'A' }],
    ['running', 'failed', { kind: 'step-failed', botName: 'A' }],
    ['running', 'pending', null],
    ['waiting', 'done', { kind: 'step-done', botName: 'A' }],
    ['waiting', 'failed', { kind: 'step-failed', botName: 'A' }],
  ] as const)('maps plan %s with %s current step', (status, currentStepStatus, expected) => {
    expect(botGroupSidebarPlanPreview(summary(status, currentStepStatus))).toEqual(expected);
  });
});

describe('bot group copy variants (shared by desktop and phone)', () => {
  it('speaks about a step for member notices inside a plan', () => {
    expect(botGroupNoticeVariant('member-joined', false)).toBe('memberJoined');
    expect(botGroupNoticeVariant('member-failed', false)).toBe('memberFailed');
    expect(botGroupNoticeVariant('member-failed', true)).toBe('stepFailed');
    expect(botGroupNoticeVariant('plan-stopped', true)).toBe('planStopped');
    expect(botGroupNoticeVariant(null, true)).toBeNull();
    expect(botGroupNoticeVariant('toString' as BotGroupNoticeCode, false)).toBeNull();
  });

  it('names only the refusals the user can act on', () => {
    expect(botGroupErrorVariant('PLAN_OPEN')).toBe('planOpen');
    expect(botGroupErrorVariant('MENTION_UNAVAILABLE')).toBe('mentionUnavailable');
    expect(botGroupErrorVariant('ALL_HUMANS_MENTION_FORBIDDEN')).toBe('allHumansMentionForbidden');
    expect(botGroupErrorVariant('INTERNAL')).toBeNull();
    expect(botGroupErrorVariant('constructor' as BotGroupErrorCode)).toBeNull();
    expect(botGroupErrorVariant(undefined)).toBeNull();
  });

  it('defaults @everyone to owners and admins and allows all members when enabled', () => {
    const member = (role: 'owner' | 'admin' | 'member'): BotGroupMemberView => ({
      botId: 'me', actorId: 'me', actorKind: 'human', isSelf: true, isOwned: true, role,
      name: 'Me', avatar: '', avatarColor: '', status: 'active',
    });
    expect(canMentionAllInBotGroup({ serverBacked: false, members: [member('member')] })).toBe(true);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: false, allowMemberMentionAll: false, members: [member('member')] })).toBe(true);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: true, members: [member('member')] })).toBe(false);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: true, allowMemberMentionAll: false, members: [member('member')] })).toBe(false);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: true, allowMemberMentionAll: true, members: [member('member')] })).toBe(true);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: true, allowMemberMentionAll: false, members: [member('admin')] })).toBe(true);
    expect(canMentionAllInBotGroup({ serverBacked: true, supportsMemberMentionAll: true, allowMemberMentionAll: false, members: [member('owner')] })).toBe(true);
  });
});

describe('plan follow-up and composer state', () => {
  it('offers the next step after a finished one and a retry after a failed one', () => {
    expect(botGroupPlanFollowUp(plan())).toEqual({ kind: 'continue', next: plan().steps[1] });
    const failed = plan({ steps: [{ ...plan().steps[0]!, status: 'failed' }, plan().steps[1]!] });
    expect(botGroupPlanFollowUp(failed)).toEqual({ kind: 'retry', failed: failed.steps[0] });
    expect(botGroupPlanFollowUp(plan({ status: 'running' }))).toBeNull();
  });

  it('blocks a new 安排分工 while a plan runs or waits', () => {
    expect(isBotGroupDivisionBlocked(botGroupComposerPlanState(plan()))).toBe(true);
    expect(isBotGroupDivisionBlocked(botGroupComposerPlanState(plan({ status: 'proposed' })))).toBe(false);
    expect(botGroupComposerPlanState(plan())).toEqual({ kind: 'waiting', botName: 'A', stepDone: true });
  });

  it.each(['running', 'waiting'] as const)('keeps the %s work-plan gate without promising unmentioned delivery', status => {
    const state = botGroupComposerPlanState(plan({ kind: 'work', status }), 'mentioned');
    expect(state).toMatchObject({ kind: status, botName: '' });
    expect(isBotGroupDivisionBlocked(state)).toBe(true);
  });

  it.each([
    ['who may add to it', 'running', true, 'all', { kind: 'running', botName: 'A', talk: true }],
    ['who cannot add to it', 'running', false, 'all', null],
    ['waiting for 继续', 'waiting', true, 'all', null],
    ['requiring an explicit mention', 'running', true, 'mentioned', null],
  ] as const)('gives a queue %s the matching composer state', (_label, status, canAdd, replyMode, expected) => {
    expect(botGroupComposerPlanState(plan({ kind: 'talk', status, canAdd }), replyMode)).toEqual(expected);
  });
});

describe('queue lanes', () => {
  it.each([['chat', true], ['owner', false], ['tools', false]] as const)('a %s queue lane is chat-only: %s', (mode, chatOnly) => {
    const key = chatGroupTalkRouteKey('g1', { mode, revision: 2 }, 'q1');
    expect(isChatOnlyGroupLane(key)).toBe(chatOnly);
    expect(groupLaneOfRouteKey(key)).toBe(`group:g1:access:${mode}:2`);
  });
});

describe('group body component display', () => {
  const rich = (...nodes: Array<Record<string, unknown>>) => '```cindy-ui\n' + nodes.map((node, i) => JSON.stringify({ version: 1, seq: i + 1, op: 'create', id: `n${i}`, ...node })).join('\n') + '\n```';
  it('preserves a code caption as literal text after the code', () => {
    const content = rich({ kind: 'code', props: { text: 'const x = 1;', language: 'js', caption: '<name> *literal*' } });
    expect(botGroupBodyParts(content, 'bot')).toEqual([
      { kind: 'markdown', content: '```js\nconst x = 1;\n```' },
      { kind: 'text', content: '<name> *literal*' },
    ]);
  });
  it('retains the source block when a chart has an unavailable item', () => {
    const block = rich({ kind: 'chart', props: { label: 'Totals', data: [
      { label: 'Known', value: 3 }, { label: 'Missing', value: { ref: 'missing' } },
    ] } });
    expect(botGroupBodyParts('Before\n\n' + block + '\nAfter', 'bot')).toEqual([
      { kind: 'markdown', content: 'Before\n\n' },
      { kind: 'markdown', content: block + '\n' },
      { kind: 'markdown', content: 'After' },
    ]);
  });
  it('still projects a fully resolved chart including zero', () => {
    const content = rich({ kind: 'chart', props: { label: 'Totals', data: [
      { label: 'Zero', value: 0 }, { label: 'Known', value: 3 },
    ] } });
    expect(botGroupBodyParts(content, 'bot')).toEqual([{ kind: 'text', content: 'Totals\nZero: 0\nKnown: 3' }]);
  });
  it('keeps literal text literal, Markdown authored formatting, and surrounding prose in order', () => {
    const content = 'Before\n\n' + rich({ kind: 'text', props: { text: '<name> *literal* & \n    indented' } }, { kind: 'markdown', props: { text: '**bold**' } }) + '\nAfter';
    expect(botGroupBodyParts(content, 'bot')).toEqual([
      { kind: 'markdown', content: 'Before\n\n' },
      { kind: 'text', content: '<name> *literal* & \n    indented' },
      { kind: 'markdown', content: '**bold**' },
      { kind: 'markdown', content: 'After' },
    ]);
  });
  it.each(['', 'Normal **text**', '```json\n{"op":"create"}\n```', '````md\n```cindy-ui\nexample\n```\n````'])('preserves ordinary or example body %s', content => {
    expect(botGroupBodyParts(content, 'bot')).toEqual(content ? [{ kind: 'markdown', content }] : []);
  });
  it.each(['user', 'system'] as const)('does not convert %s authors', authorKind => {
    const content = rich({ kind: 'text', props: { text: 'Example' } });
    expect(botGroupBodyParts(content, authorKind)).toEqual([{ kind: 'markdown', content }]);
  });
  it.each([rich({ kind: 'text', props: { text: '' } }), rich({ kind: 'range' }), '```cindy-ui\ninvalid\n```'])('retains unreadable source %s', content => {
    expect(botGroupBodyParts(content, 'bot')).toEqual([{ kind: 'markdown', content }]);
  });
  it.each(['image', 'video', 'audio', 'svg'])('keeps %s descriptions but never an internal source or an attachment promise', kind => {
    for (const src of ['cindy-media://blobs/example.png', 'file:///private/image.png', 'xdt-file:///image.png', '/private/image.png', 'javascript:alert(1)', 'data:image/png;base64,AA==']) {
      expect(botGroupBodyParts(rich({ kind, props: { label: 'Title', alt: 'Description', caption: 'Caption', src } }), 'bot'))
        .toEqual([{ kind: 'text', content: 'Title\nDescription\nCaption' }]);
    }
  });
  it.each(['image', 'video', 'audio'])('preserves a public %s link with and without a description', kind => {
    const src = `https://example.test/public-${kind}`;
    expect(botGroupBodyParts(rich({ kind, props: { src, caption: '*literal* [caption]' } }), 'bot')).toEqual([
      { kind: 'text', content: '*literal* [caption]' },
      { kind: 'markdown', content: `<${src}>` },
    ]);
    expect(botGroupBodyParts(rich({ kind, props: { src } }), 'bot').at(-1))
      .toEqual({ kind: 'markdown', content: `<${src}>` });
  });
  it('encodes public media URL delimiters without creating additional Markdown content', () => {
    const src = 'http://example.test/image>![fake](file:///private/image.png)';
    expect(botGroupBodyParts(rich({ kind: 'image', props: { src } }), 'bot')).toEqual([
      { kind: 'text', content: '🖼' },
      { kind: 'markdown', content: '<http://example.test/image%3E![fake](file:///private/image.png)>' },
    ]);
  });
  it('keeps an undescribed image visible as a placeholder without exposing protocol source', () => {
    expect(botGroupBodyParts(rich({ kind: 'image', props: { src: 'cindy-media://blobs/example.png' } }), 'bot'))
      .toEqual([{ kind: 'text', content: '🖼' }]);
  });
  it('uses final tree content and exposes media descriptions without requesting local media', () => {
    const content = rich({ kind: 'stack', props: { label: 'Summary' } }, { parent: 'n0', kind: 'text', props: { text: 'Old' } },
      { op: 'patch', id: 'n1', props: { text: 'Updated' } }, { kind: 'image', props: { alt: 'Diagram', src: 'cindy-media://blobs/example.png' } });
    expect(botGroupBodyParts(content, 'bot')).toEqual([
      { kind: 'text', content: 'Summary' }, { kind: 'text', content: 'Updated' },
      { kind: 'text', content: 'Diagram' },
    ]);
  });
});

describe('unclaimed talk turn controls', () => {
  it('allows future pending turns only on capable hosts and leaves running turns protected', () => {
    const current = { position: 0, botId: 'a', botName: 'A', task: '', status: 'running' as const, executionId: 'run', executionStatus: 'running' };
    const future = { position: 1, canStop: true, botId: 'b', botName: 'B', task: '', status: 'pending' as const };
    const value = plan({ kind: 'talk', status: 'running', currentStep: 0, canManage: true, supportsPendingSkip: true, steps: [current, future] });
    expect(canSkipBotGroupPlanStep(value, current)).toBe(false);
    expect(canSkipBotGroupPlanStep(value, future)).toBe(true);
    expect(canSkipBotGroupPlanStep({ ...value, status: 'waiting' }, future)).toBe(true);
    for (const overrides of [{ supportsPendingSkip: undefined }, { kind: 'work' as const }, { canManage: false }, { status: 'stopped' as const }]) {
      expect(canSkipBotGroupPlanStep({ ...value, ...overrides }, future)).toBe(false);
    }
    expect(canSkipBotGroupPlanStep(value, { ...future, status: 'skipped' })).toBe(false);
  });
  const queued = () => plan({ kind: 'talk', status: 'running', canManage: true,
    steps: [{ position: 0, botId: 'a', botName: 'A', task: '', status: 'running', canStop: true, executionId: 'run', executionStatus: 'queued' }],
  });
  it('labels queued work without claiming that the device started it', () => {
    const value = queued();
    expect(botGroupPlanStepState(value, value.steps[0])).toBe('queued');
    expect(canSkipBotGroupPlanStep(value, value.steps[0])).toBe(true);
    expect(botGroupPlanStepState({ ...value, status: 'stopped' }, value.steps[0])).toBe('stopped');
    expect(botGroupPlanStepState(value, { ...value.steps[0], executionStatus: 'running' })).toBe('running');
  });
  it('offers no skip for legacy snapshots, running devices, work plans or viewers', () => {
    const value = queued();
    for (const overrides of [{ kind: 'work' as const }, { canManage: false }, { status: 'stopped' as const }, { currentStep: 1 }]) {
      expect(canSkipBotGroupPlanStep({ ...value, ...overrides }, value.steps[0])).toBe(false);
    }
    for (const overrides of [{ canStop: false }, { canStop: undefined }, { executionId: undefined }, { executionStatus: undefined }, { executionStatus: 'running' }]) {
      expect(canSkipBotGroupPlanStep(value, { ...value.steps[0], ...overrides })).toBe(false);
    }
  });
  it('continues a skipped talk turn without treating a work dependency as complete', () => {
    const value = plan({ kind: 'talk' });
    value.steps[0].status = 'skipped';
    expect(botGroupPlanFollowUp(value)?.kind).toBe('continue');
    expect(botGroupPlanFollowUp({ ...value, kind: 'work' })).toBeNull();
  });

  it('shows a discussion turn that published nothing as skipped', () => {
    const value = plan({ kind: 'talk', steps: [
      { position: 0, botId: 'a', botName: 'A', task: '', status: 'done', resultMessageId: null },
      { position: 1, botId: 'b', botName: 'B', task: '', status: 'done', resultMessageId: '90000000-0000-4000-8000-000000000001' },
      { position: 2, botId: 'a', botName: 'A', task: '', status: 'done' },
    ] });
    expect(botGroupPlanStepState(value, value.steps[0])).toBe('skipped');
    expect(botGroupPlanStepState(value, value.steps[1])).toBe('done');
    expect(botGroupPlanStepState(value, value.steps[2])).toBe('done');
    expect(botGroupPlanStepState({ ...value, kind: 'work' }, value.steps[0])).toBe('done');
  });
});

it('keeps concurrent execution updates between their original neighboring messages', () => {
  const messages = [{ id: 'request', createdAt: 10 }, { id: 'later', createdAt: 30 }];
  const first = { id: 'first', startedAt: 20, status: 'running' };
  const second = { id: 'second', startedAt: 25, status: 'queued' };
  const ids = (work: typeof first[], rows = messages) => interleaveBotGroupWork(rows, work).map(row => row.value.id);
  expect(ids([second, first])).toEqual(['request', 'first', 'second', 'later']);
  expect(ids([{ ...first, status: 'stopping' }, second], [...messages, { id: 'newest', createdAt: 40 }]))
    .toEqual(['request', 'first', 'second', 'later', 'newest']);
  expect(ids([second])).toEqual(['request', 'second', 'later']);
  expect(ids([])).toEqual(['request', 'later']);
});

describe('collapseBotGroupMemberJoined', () => {
  const joined = (id: string, authorName: string, extra: Partial<BotGroupMessageView> = {}): BotGroupMessageView => ({
    id, sequence: 1, kind: 'notice', authorKind: 'system', authorBotId: null, authorName,
    content: '', noticeCode: 'member-joined', planId: null, files: [], attachments: [],
    mentions: { all: false, botIds: [] }, createdAt: 1000, threadRootId: null, ...extra,
  });
  const chat = (id: string): BotGroupMessageView => ({
    ...joined(id, 'Host'), kind: 'message', authorKind: 'user', noticeCode: null, content: 'Hello',
  });

  it('keeps isolated joins untouched and collapses consecutive runs with deduplicated names', () => {
    const messages = [
      joined('solo', 'Solo'),
      chat('m1'),
      joined('j1', 'Alice'),
      joined('j2', 'Bob'),
      joined('j3', 'Alice'),
      joined('j4', 'Carol'),
      chat('m2'),
      joined('r1', 'Dave'),
      joined('r2', 'Dave'),
      { ...joined('other', 'Bot'), noticeCode: 'member-failed' as const },
      joined('j5', 'Eve'),
      joined('j6', 'Frank'),
    ];
    const result = collapseBotGroupMemberJoined(messages);
    expect(result.messages.map((m) => m.id)).toEqual(['solo', 'm1', 'j1', 'm2', 'r1', 'other', 'j5']);
    expect(result.joinedNamesByMessageId.has('solo')).toBe(false);
    expect(result.joinedNamesByMessageId.get('j1')).toEqual(['Alice', 'Bob', 'Carol']);
    expect(result.joinedNamesByMessageId.get('r1')).toEqual(['Dave']);
    expect(result.joinedNamesByMessageId.get('j5')).toEqual(['Eve', 'Frank']);
  });

  it('breaks runs on deleted or empty-name notices', () => {
    const messages = [
      joined('j1', 'Alice'),
      joined('j2', 'Deleted', { deleted: true }),
      joined('j3', 'Bob'),
      joined('j4', '   '),
      joined('j5', 'Carol'),
    ];
    const result = collapseBotGroupMemberJoined(messages);
    expect(result.messages.map((m) => m.id)).toEqual(['j1', 'j2', 'j3', 'j4', 'j5']);
    expect(result.joinedNamesByMessageId.size).toBe(0);
  });
});

describe('receipt-backed live execution placement', () => {
  it('uses the source row before a delayed start without cloning the work', () => {
    const work = { executionId: 'a', sourceMessageId: 'request', startedAt: 50 };
    const entries = interleaveBotGroupWork([{ id: 'request', createdAt: 10 }, { id: 'later', createdAt: 30 }], [work]);
    expect(entries.map(entry => entry.kind)).toEqual(['message', 'work', 'message']);
    expect(entries[1]!.value).toBe(work);
  });
  it('recognizes the receipt alias of an optimistic row', () => {
    const work = { executionId: 'a', sourceMessageId: 'server-request' };
    const entries = interleaveBotGroupWork([{ id: 'pending:request', serverMessageId: 'server-request', createdAt: 10 }, { id: 'later', createdAt: 30 }], [work]);
    expect(entries.map(entry => entry.kind)).toEqual(['message', 'work', 'message']);
    expect(entries[1]!.value).toBe(work);
  });
  it('retires a live row already represented by the completed process', () => {
    const answer = { id: 'answer', createdAt: 50, process: { executionId: 'a' } };
    expect(interleaveBotGroupWork([answer], [{ executionId: 'a', timelineAt: 20 }])).toEqual([{ kind: 'message', value: answer, index: 0 }]);
  });
});

it('pins receipt-backed work to its exact row despite differing source clocks', () => {
  const own = { executionId: 'a', sourceMessageId: 'server-own' };
  const other = { executionId: 'b', sourceMessageId: 'other' };
  const entries = interleaveBotGroupWork([{ id: 'local-own', serverMessageId: 'server-own', createdAt: 50 }, { id: 'other', createdAt: 30 }], [other, own]);
  expect(entries.map(entry => entry.kind === 'message' ? entry.value.id : entry.value.executionId)).toEqual(['local-own', 'a', 'other', 'b']);
});

describe('enterprise human display name formatting', () => {
  it('appends · OrgName only for humans with showOrgName and no group nickname', () => {
    expect(chatGroupHumanDisplayName({ actorKind: 'human', name: '林知行', orgName: '星辰科技', showOrgName: true })).toBe('林知行 · 星辰科技');
    expect(chatGroupHumanDisplayName({ actorKind: 'human', name: '林知行 · 星辰科技', orgName: '星辰科技', showOrgName: true })).toBe('林知行 · 星辰科技');
    expect(chatGroupHumanDisplayName({ actorKind: 'human', name: '阿行', nickname: '阿行', orgName: '星辰科技', showOrgName: true })).toBe('阿行');
    expect(chatGroupHumanDisplayName({ actorKind: 'human', name: '林知行', orgName: '星辰科技', showOrgName: false })).toBe('林知行');
    expect(chatGroupHumanDisplayName({ actorKind: 'bot', name: 'Cindy', orgName: '星辰科技', showOrgName: true })).toBe('Cindy');
  });

  it('keeps companion owner labels on the human base name without nested org suffixes when disambiguating collisions', () => {
    const owner = { id: 'h1', kind: 'human', state: 'joined', name: '林知行', orgName: '星辰科技', showOrgName: true };
    const groupCindy = { id: 'cindy', kind: 'bot', state: 'joined', name: 'Cindy', assistant: true };
    const bot = { id: 'b1', kind: 'bot', state: 'joined', name: 'Cindy', ownerActorId: 'h1', ownerName: '林知行' };
    expect(chatGroupOwnerName(bot, [owner, bot])).toBe('林知行');
    expect(chatGroupMemberName(bot, [owner, bot])).toBe('Cindy');
    expect(chatGroupMemberName(bot, [owner, bot, groupCindy])).toBe('Cindy (林知行)');
    expect(chatGroupMemberName(bot, [owner, bot, groupCindy], undefined, { assistantEnabled: false })).toBe('Cindy');
  });
});

describe('companion labels with collision-only disambiguation', () => {
  const me = { id: 'me', kind: 'human', state: 'joined', name: 'Chris' };
  const ann = { id: 'ann', kind: 'human', state: 'joined', name: 'Ann' };
  const companion = (id: string, name: string, ownerActorId: string) => ({ id, kind: 'bot', state: 'joined', name, ownerActorId });
  const mine = companion('mine', '蓝杉', 'me');
  const myOther = companion('my-other', '蓝杉', 'me');
  const myNamesake = companion('my-namesake', '青禾', 'me');
  const hers = companion('hers', '青禾', 'ann');
  const herUnique = companion('her-unique', 'XD Game', 'ann');
  const namesakeOfAnn = companion('ann-namesake', 'Ann', 'me');
  const namesakeOfCindy = companion('cindy-namesake', 'Cindy', 'me');
  const namesakeOfOrgMember = companion('org-namesake', 'Ann · Studio', 'me');
  const groupCindy = { id: 'cindy', kind: 'bot', state: 'joined', name: 'Cindy', assistant: true };
  const members = [me, { ...ann, orgName: 'Studio', showOrgName: true }, mine, myOther, myNamesake, hers, herUnique,
    namesakeOfAnn, namesakeOfCindy, namesakeOfOrgMember, groupCindy];

  it.each([
    ['my own unique companion reads plainly, also beside another of mine', mine, 'me', '蓝杉'],
    ['unique companion reads plainly for other readers too', mine, 'ann', '蓝杉'],
    ['someone else\'s unique companion reads plainly without owner suffix', herUnique, 'me', 'XD Game'],
    ['someone else\'s colliding companion keeps its owner', hers, 'me', '青禾 (Ann)'],
    ['mine sharing the name of someone else\'s companion keeps the suffix', myNamesake, 'me', '青禾 (Chris)'],
    ['and so does theirs for its own owner', hers, 'ann', '青禾 (Ann)'],
    ['mine sharing a person\'s name keeps the suffix', namesakeOfAnn, 'me', 'Ann (Chris)'],
    ['mine sharing the group Cindy\'s name keeps the suffix', namesakeOfCindy, 'me', 'Cindy (Chris)'],
    ['mine sharing a person\'s organization-qualified name keeps the suffix', namesakeOfOrgMember, 'me', 'Ann · Studio (Chris)'],
    ['shared text keeps unique companions plain regardless of viewer', mine, undefined, '蓝杉'],
    ['shared text still disambiguates colliding companions', hers, undefined, '青禾 (Ann)'],
  ] as const)('%s', (_case, member, selfId, label) => {
    expect(chatGroupMemberName(member, members, selfId)).toBe(label);
  });

  it('disambiguates active collisions uniformly even when other humans have left, and ignores left bots', () => {
    const herLeftBehind = { ...hers, ownerName: 'Ann' };
    const leftBot = { ...companion('left-bot', '蓝杉', 'ann'), state: 'left', ownerName: 'Ann' };
    const alone = [me, { ...ann, state: 'left' }, mine, leftBot, myNamesake, herLeftBehind, namesakeOfCindy, groupCindy];
    expect([mine, myNamesake, namesakeOfCindy, herLeftBehind].map(member => chatGroupMemberName(member, alone, 'me')))
      .toEqual(['蓝杉', '青禾 (Chris)', 'Cindy (Chris)', '青禾 (Ann)']);
    expect(chatGroupMemberName(namesakeOfCindy, alone, 'me', { assistantEnabled: false })).toBe('Cindy');
  });

  it('keeps unique companion plain when no other members are projected', () => {
    expect(chatGroupMemberName({ ...mine, ownerName: 'Chris' }, [], 'me')).toBe('蓝杉');
  });

  it.each([false, true])('keeps projected names individually addressable (agent roster: %s)', everyNamesake => {
    const other = companion('other', 'Pico', 'ann');
    const namesake = companion('namesake', 'Pico (Ann)', 'me');
    const chained = companion('chained', 'Pico (Ann) (Chris)', 'me');
    const group = [me, ann, chained, namesake, other];
    const roster = [other, namesake, chained].map(member => ({
      botId: member.id, name: chatGroupMemberName(member, group, 'me', { everyNamesake }),
      displayName: member.name, aliases: [chatGroupQualifiedMemberName(member, group)],
    }));
    expect(roster.map(member => member.name)).toEqual([
      'Pico', 'Pico (Ann) (Chris)', 'Pico (Ann) (Chris) (Chris)',
    ]);
    for (const member of roster) {
      expect(resolveBotGroupMentions(`@${member.name} 请检查`, { members: roster, allLabels: [] }).botIds)
        .toEqual([member.botId]);
    }
    expect(resolveBotGroupMentions('@Pico (Ann) 请检查', { members: roster, allLabels: [] }).botIds)
      .toEqual([other.id]);
  });

  it.each(['multiplayer', 'solo agent', 'solo composer'] as const)('does not retarget a legacy complete name (%s)', mode => {
    const pico = companion('pico', 'Pico', 'me');
    const literal = companion('literal', 'Pico (Chris)', 'me');
    const group = mode === 'multiplayer' ? [me, ann, pico, literal] : [me, pico, literal];
    const views: BotGroupMemberView[] = [pico, literal].map(member => ({
      botId: member.id, actorKind: 'bot', isOwned: true, ownerName: 'Chris', displayName: member.name,
      name: chatGroupMemberName(member, group, 'me', { everyNamesake: mode === 'solo agent' }),
      avatar: '', avatarColor: '', status: 'active',
    }));
    const members = mode === 'solo agent' ? views.map((member, index) => ({
      ...member, aliases: [chatGroupQualifiedMemberName([pico, literal][index]!, group)],
    })) : chatGroupMentionRoster(views);
    const input = { members, allLabels: [] };
    expect(views.map(member => member.name)).toEqual(['Pico', 'Pico (Chris) (Chris)']);
    expect(resolveBotGroupMentions('@Pico (Chris) 请检查', input).botIds).toEqual(['pico']);
    expect(resolveBotGroupMentions('@Pico (Chris) (Chris) 请检查', input).botIds).toEqual(['literal']);
  });

  it('disambiguates own Cindy alongside group Cindy and keeps legacy @Cindy (Chris) addressable', () => {
    const view = (member: typeof namesakeOfCindy | typeof groupCindy, alone: Parameters<typeof chatGroupMemberName>[1]) => ({
      botId: member.id, actorId: member.id, actorKind: 'bot',
      assistant: 'assistant' in member && member.assistant === true,
      isOwned: 'ownerActorId' in member && member.ownerActorId === 'me',
      ownerName: 'ownerActorId' in member ? 'Chris' : '', name: chatGroupMemberName(member, alone, 'me'), avatar: '', avatarColor: '', status: 'active',
    }) as BotGroupMemberView;
    const alone = [me, namesakeOfCindy, groupCindy];
    const roster = chatGroupMentionRoster([view(namesakeOfCindy, alone), view(groupCindy, alone)]);
    expect(roster.map(member => member.name)).toEqual(['Cindy (Chris)', 'Cindy']);
    const input = { members: roster, allLabels: [] };
    expect(ambiguousBotGroupMentionLabels('@Cindy (Chris) 请检查', input)).toEqual([]);
    expect(resolveBotGroupMentions('@Cindy (Chris) 请检查', input).botIds).toEqual(['cindy-namesake']);
    expect(resolveBotGroupMentions('@Cindy 请检查', input).botIds).toEqual(['cindy']);
  });

  it('keeps legacy qualified alias for non-owned companions and supports owner-name directory search only', () => {
    const foreign: BotGroupMemberView = {
      botId: 'xd-game', actorId: 'xd-game', actorKind: 'bot', isOwned: false,
      name: 'XD Game', displayName: 'XD Game', ownerName: '张乾',
      avatar: '', avatarColor: '', status: 'active',
    };
    expect(chatGroupOwnedCompanionLabels(foreign)).toEqual(['XD Game (张乾)']);
    const directorySearch = createBotGroupMemberSearch([foreign], m => m.name);
    expect(directorySearch('张乾').map(m => m.botId)).toEqual(['xd-game']);
    expect(directorySearch('zhangqian').map(m => m.botId)).toEqual(['xd-game']);
    const mentionSearch = createBotGroupMemberSearch([foreign]);
    expect(mentionSearch('张乾')).toEqual([]);
    expect(mentionSearch('XD').map(m => m.botId)).toEqual(['xd-game']);
  });

  it('keeps every @ spelling pointing at one companion', () => {
    const group = [me, ann, mine, hers, myNamesake, herUnique, namesakeOfCindy, groupCindy];
    const roster = group.filter(member => member.kind === 'bot').map(member => ({ botId: member.id,
      name: chatGroupMemberName(member, group, 'me'), displayName: member.name, aliases: [chatGroupQualifiedMemberName(member, group)] }));
    const target = (text: string) => resolveBotGroupMentions(text, { members: roster, allLabels: [] }).botIds;
    expect(target('@蓝杉 看一下')).toEqual(['mine']);
    expect(target('@蓝杉 (Chris) 看一下')).toEqual(['mine']);
    expect(target('@XD Game 看一下')).toEqual(['her-unique']);
    expect(target('@XD Game (Ann) 看一下')).toEqual(['her-unique']);
    expect(target('@青禾 (Ann) 看一下')).toEqual(['hers']);
    expect(target('@青禾 (Chris) 看一下')).toEqual(['my-namesake']);
    expect(target('@Cindy 看一下')).toEqual(['cindy']);
    expect(target('@Cindy (Chris) 看一下')).toEqual(['cindy-namesake']);
  });

  it.each([
    ['@小助理🐈‍⬛ 排查 429 报错', '排查 429 报错'],
    ['@小助理🐈‍⬛排查 429 报错', '排查 429 报错'],
    ['@Cindy @小助理🐈‍⬛，一起看下', '一起看下'],
    ['@所有人：今天发版检查', '今天发版检查'],
    ['@Everyone please check', 'please check'],
    ['@All buddies', ''],
    ['@Alle Freunde bitte prüfen', 'bitte prüfen'],
    ['@すべての仲間 確認', '確認'],
    ['@모든 동반자 확인', '확인'],
    ['＠Cindy: review PR', 'review PR'],
    ['@小助理🐈‍⬛', ''],
    ['帮我查下 @小助理🐈‍⬛ 的配置', '帮我查下 @小助理🐈‍⬛ 的配置'],
    ['@Anna check login', '@Anna check login'],
    ['@cindy/maker-shared 构建失败', '@cindy/maker-shared 构建失败'],
  ])('strips only leading group mentions for title seed: %s -> %s', (input, expected) => {
    const members = [
      { botId: 'cat', name: '小助理🐈‍⬛', displayName: '小助理🐈‍⬛' },
      { botId: 'cindy', name: 'Cindy', displayName: 'Cindy' },
      { botId: 'cindy-lower', name: 'cindy', displayName: 'cindy' },
      { botId: 'ann', name: 'Ann', displayName: 'Ann' },
    ];
    expect(stripLeadingBotGroupMentions(input, { members, allLabels: BOT_GROUP_BROADCAST_MENTION_LABELS })).toBe(expected);
  });
});

describe('in-group thread index filtering and quiet unread projection', () => {
  const thread = (overrides: Partial<BotGroupThreadSummary> & { rootId: string }): BotGroupThreadSummary => ({
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: `Root ${overrides.rootId}`,
    replyCount: 2,
    unread: { count: 0, mentioned: false },
    following: false,
    lastReply: { authorName: 'Bob', text: `Reply ${overrides.rootId}`, createdAt: 100 },
    ...overrides,
  });

  const threads: BotGroupThreadSummary[] = [
    thread({ rootId: 'participated-quiet', participated: true, unread: { count: 2, mentioned: false }, lastReply: { authorName: 'Bob', text: 'Updated PR', createdAt: 300 } }),
    thread({ rootId: 'read-mention', mentionedMe: true, unread: { count: 0, mentioned: false }, lastMention: { messageId: 'm-read', authorName: 'Carol', text: '@me please check billing', createdAt: 250 }, lastReply: { authorName: 'Carol', text: 'done', createdAt: 260 } }),
    thread({ rootId: 'unread-mention', mentionedMe: true, unread: { count: 1, mentioned: true, latest: 9 }, lastMention: { messageId: 'm-new', authorName: 'Dan', text: '@me deploy now', createdAt: 150 }, lastReply: { authorName: 'Dan', text: '@me deploy now', createdAt: 150 } }),
    thread({ rootId: 'followed-unread', following: true, unread: { count: 3, mentioned: false, latest: 12 }, lastReply: { authorName: 'Eve', text: 'New build ready', createdAt: 400 } }),
    thread({ rootId: 'unrelated', unread: { count: 4, mentioned: false }, lastReply: { authorName: 'Frank', text: 'Lunch plans', createdAt: 500 } }),
  ];

  it('uses one unread mention for preview and focus only in mine, then returns to the visible tail', () => {
    const row = thread({
      rootId: 'billing', mentionedMe: true, unread: { count: 2, mentioned: true },
      lastMention: { messageId: 'm1', authorName: 'Alice', text: '@me\nverify', createdAt: 10 },
      lastReply: { authorName: 'Bob', text: 'invoice.pdf', createdAt: 20 },
    });
    expect(botGroupThreadPreview(row, 'mine')).toEqual({ authorName: 'Alice', text: '@me verify', focusMessageId: 'm1' });
    const latest = { authorName: 'Bob', text: 'invoice.pdf', focusMessageId: undefined };
    expect(botGroupThreadPreview(row, 'all')).toStrictEqual(latest);
    expect(botGroupThreadPreview({ ...row, unread: { count: 0, mentioned: false } }, 'mine')).toStrictEqual(latest);
    expect(botGroupThreadPreview({ ...row, lastMention: null }, 'mine')).toStrictEqual(latest);
    expect(botGroupThreadPreview({ ...row, lastReply: null }, 'all')).toBeNull();
  });

  it('excludes an individually read mention and focuses only an available unread alternative in the same thread', () => {
    const stale = threads[2]!;
    const remaining = { ...stale, lastMention: { messageId: 'earlier', authorName: 'Sam', text: '@me first', createdAt: 120 } };
    const reads = botGroupThreadMentionReads('unread-mention:1:0#m-new,other', [remaining]);
    expect(botGroupThreadPreview(stale, 'mine', reads)).toEqual({ authorName: 'Sam', text: '@me first', focusMessageId: 'earlier' });
    expect(botGroupThreadPreview(stale, 'all', reads)?.text).toBe('@me deploy now');
    expect(botGroupThreadPreview({ ...stale, rootId: 'other' }, 'mine', reads)).toBeNull();
    expect(botGroupThreadPreview(stale, 'mine', botGroupThreadMentionReads('#m-new,earlier', [remaining]))).toBeNull();
  });

  it('only fills a visible active root missing from the index before its first reply', () => {
    const root: BotGroupMessageView = {
      id: 'first', sequence: 1, kind: 'message', authorKind: 'user', isSelf: true, authorBotId: null,
      authorName: 'Jo', title: 'Report', content: 'Build a report', noticeCode: null, planId: null,
      files: [], attachments: [], mentions: { all: false, botIds: [] }, createdAt: 100,
    };
    const ids = new Set(['first', 'deleted', 'other', 'old', 'hidden']);
    const rows = includeRunningThreadRoots([], ids, [
      root, { ...root, id: 'deleted', deleted: true }, { ...root, id: 'other', isSelf: false },
      { ...root, id: 'old', replyCount: 1 }, { ...root, id: 'inactive' },
    ]);
    expect(rows.map(item => item.rootId)).toEqual(['first', 'other']);
    expect(filterBotGroupThreads(rows, 'mine', 'report').recent).toMatchObject([{ rootId: 'first', rootText: 'Report' }]);
    const named = { ...root, isSelf: false, mentions: { all: false, botIds: ['viewer'] } };
    const mine = (message: BotGroupMessageView, viewer: string) =>
      filterBotGroupThreads(includeRunningThreadRoots([], ids, [message], { selfActorId: viewer }), 'mine', '');
    expect(mine(named, 'viewer').recent).toMatchObject([{ rootId: 'first', mentionedMe: true, unread: { count: 0 } }]);
    expect(mine(named, 'other').recent).toEqual([]);
    expect(mine({ ...named, mentions: { ...named.mentions, all: true } }, 'viewer').recent).toEqual([]);
    const followed = (threadReadSignature: string, followOverrides?: ReadonlyMap<string, boolean>) =>
      filterBotGroupThreads(includeRunningThreadRoots([], ids, [{ ...root, isSelf: false }], {
        threadReadSignature, followOverrides,
      }), 'mine', '').recent;
    expect(followed('FIRST:0:1#')).toMatchObject([{ rootId: 'first', following: true, unread: { count: 0 } }]);
    expect(followed('first:0:0|other:0:1')).toEqual([]);
    expect(followed('first:0:1', new Map([['first', false]]))).toEqual([]);
    const indexed = [thread({ rootId: 'first' })];
    expect(includeRunningThreadRoots(indexed, ids, [root])).toBe(indexed);
    expect(includeRunningThreadRoots([], new Set(), [root])).toEqual([]);
    const attached: BotGroupMessageView = {
      ...root, id: 'attached', title: null,
      content: '已生成 [验收报告](cindy-attachment://60000000-0000-4000-8000-000000000001)',
    };
    expect(includeRunningThreadRoots([], new Set(['attached']), [attached])[0]?.rootText).toBe('已生成 验收报告');
  });

  it('retains a topic until its final running speaker finishes, excluding main, unknown and inactive work', () => {
    const speaker = { botId: 'a', sessionId: null, activity: 'reply', executionStatus: 'running', threadRootId: 't' } as const;
    const round = { status: 'running' as const, canContinue: false };
    const other = { ...speaker, botId: 'b' };
    expect([...runningBotGroupThreadIds({ ...round, speakers: [
      speaker, other, { ...speaker, threadRootId: null }, { ...speaker, threadRootId: undefined },
      { ...speaker, threadRootId: 'queue', executionStatus: 'queued' },
      { ...speaker, threadRootId: 'waiting', executionStatus: 'needs_input' },
      { ...speaker, threadRootId: 'stopped', stopping: true },
      { ...speaker, threadRootId: 'unknown', executionStatus: undefined },
    ] })]).toEqual(['t']);
    expect([...runningBotGroupThreadIds({ ...round, speakers: [other] })]).toEqual(['t']);
    expect(runningBotGroupThreadIds({ ...round, speakers: [] }).size).toBe(0);
    expect(runningBotGroupThreadIds({ ...round, speakers: [speaker], status: 'idle' }).size).toBe(0);
  });

  it('keeps participated and read @mentions discoverable under mine while keeping notifications quiet', () => {
    expect(isBotGroupThreadMine(threads[0]!)).toBe(true);
    expect(isBotGroupThreadActionable(threads[0]!)).toBe(false);
    expect(isBotGroupThreadMine(threads[4]!)).toBe(false);

    const mine = filterBotGroupThreads(threads, 'mine', '');
    expect(mine.unread.map(t => t.rootId)).toEqual(['followed-unread', 'unread-mention']);
    expect(mine.recent.map(t => t.rootId)).toEqual(['participated-quiet', 'read-mention']);

    const all = filterBotGroupThreads(threads, 'all', '');
    expect(all.unread.map(t => t.rootId)).toEqual(['followed-unread', 'unread-mention']);
    expect(all.recent.map(t => t.rootId)).toEqual(['unrelated', 'participated-quiet', 'read-mention']);
  });

  it('filters by query across root text, last reply, mention snippet, and responder names', () => {
    expect(filterBotGroupThreads(threads, 'mine', 'billing').recent.map(t => t.rootId)).toEqual(['read-mention']);
    expect(filterBotGroupThreads(threads, 'all', 'lunch').recent.map(t => t.rootId)).toEqual(['unrelated']);
    expect(filterBotGroupThreads(threads, 'mine', 'deploy').unread.map(t => t.rootId)).toEqual(['unread-mention']);
  });

  it('suppresses the header unread dot when only non-followed participated threads have replies or the sole unread thread is open', () => {
    expect(hasActionableGroupThreads([threads[0]!, threads[1]!, threads[4]!])).toBe(false);
    expect(hasActionableGroupThreads([threads[2]!], null)).toBe(true);
    expect(hasActionableGroupThreads([threads[2]!], 'unread-mention')).toBe(false);
  });

  it('extracts newest PR/MR and Issue links from thread messages, skips quote cards, and matches ref numbers in search', () => {
    const refs = extractBotGroupThreadCodeRefsFromMessages([
      {
        content: [
          { type: 'text', text: 'Updated in [PR #13080](https://github.com/makecindy/cindy/pull/13080/files) and https://git.internal.example/team/cindy/-/merge_requests/42' },
          buildBotGroupLiveTaskCard({
            taskId: 'task-1',
            deviceId: 'dev-1',
            title: 'Ship fix',
            state: 'idle',
            requesterName: 'Alice',
            botName: 'Cindy',
            prUrl: 'https://github.com/makecindy/cindy/pull/13097',
          }, { task: 'Task', untitled: 'Task', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' } }),
        ],
      },
      {
        content: [
          buildBotGroupQuoteCard({
            messageId: '20000000-0000-4000-8000-000000000001',
            authorName: 'Alice',
            authorKind: 'user',
            excerpt: 'https://github.com/makecindy/cindy/issues/9999',
            attachmentCount: 0,
            attachmentName: null,
            sequence: 1,
          }),
          { type: 'text', text: 'Follows https://github.com/makecindy/cindy/issues/13022#issuecomment-1 and https://github.com/makecindy/cindy/pull/13031' },
        ],
      },
    ]);
    expect(refs.map(ref => `${ref.kind}:${botGroupCodeRefLabel(ref)}`)).toEqual([
      'pr:#13080',
      'pr:!42',
      'pr:#13097',
      'issue:#13022',
      'pr:#13031',
    ]);
    const display = pickBotGroupThreadDisplayRefs(refs);
    expect(display.pr?.number).toBe(13080);
    expect(display.issue?.number).toBe(13022);

    const withRefs = thread({ rootId: 'has-refs', participated: true, refs });
    expect(filterBotGroupThreads([withRefs, threads[4]!], 'mine', '#13080').recent.map(t => t.rootId)).toEqual(['has-refs']);
    expect(filterBotGroupThreads([withRefs, threads[4]!], 'mine', '13022').recent.map(t => t.rootId)).toEqual(['has-refs']);
  });

  it('classifies non-text root messages (task cards, media, shares, cards) and formats restrained titles', () => {
    const labels = {
      kinds: { task: '任务', image: '图片', video: '视频', audio: '语音', file: '文件', share: '转发回复', card: '卡片' },
      empty: '没有文字内容',
    };
    const liveTaskCard = buildBotGroupLiveTaskCard({
      taskId: 'task-99',
      deviceId: 'dev-1',
      title: '修复 Windows 群聊顶部群名提示',
      state: 'idle',
      requesterName: 'zini',
      botName: 'hihi',
      prUrl: 'https://github.com/makecindy/cindy/pull/13147',
    }, { task: '任务', untitled: '未命名任务', states: { running: '进行中', waiting: '等待', idle: '空闲', failed: '失败' } });

    const taskFallback = describeBotGroupThreadRootFallback({ author: { kind: 'bot' }, content: [liveTaskCard] });
    expect(taskFallback).toEqual({ kind: 'task', text: '修复 Windows 群聊顶部群名提示' });
    expect(formatBotGroupThreadRootTitle({ rootText: taskFallback!.text, rootKind: taskFallback!.kind }, labels))
      .toBe('[任务] 修复 Windows 群聊顶部群名提示');

    expect(describeBotGroupThreadRootFallback({ author: { kind: 'human' }, content: [liveTaskCard] }))
      .toEqual({ kind: 'card', text: '' });

    expect(describeBotGroupThreadRootFallback({ content: [{ type: 'media', caption: 'IMG_4097.jpg' }] }))
      .toEqual({ kind: 'image', text: 'IMG_4097.jpg' });
    expect(formatBotGroupThreadRootTitle({ rootText: 'IMG_4097.jpg', rootKind: 'image' }, labels)).toBe('[图片]');

    expect(describeBotGroupThreadRootFallback({ content: [{ type: 'media', caption: 'demo.mp4' }] }))
      .toEqual({ kind: 'video', text: 'demo.mp4' });
    expect(formatBotGroupThreadRootTitle({ rootText: 'demo.mp4', rootKind: 'video' }, labels)).toBe('[视频]');

    expect(describeBotGroupThreadRootFallback({ content: [{ type: 'media', caption: 'voice.m4a' }] }))
      .toEqual({ kind: 'audio', text: 'voice.m4a' });
    expect(formatBotGroupThreadRootTitle({ rootText: 'voice.m4a', rootKind: 'audio' }, labels)).toBe('[语音]');

    expect(describeBotGroupThreadRootFallback({ content: [{ type: 'media', caption: 'spec.pdf' }] }))
      .toEqual({ kind: 'file', text: 'spec.pdf' });
    expect(formatBotGroupThreadRootTitle({ rootText: 'spec.pdf', rootKind: 'file' }, labels)).toBe('[文件] spec.pdf');
    expect(formatBotGroupThreadRootTitle({ rootText: '', rootKind: 'file' }, labels)).toBe('[文件]');
    expect(formatBotGroupThreadRootTitle({ rootText: '', rootKind: undefined }, labels)).toBe('没有文字内容');
  });
});

describe('group @ mention candidate sorting', () => {
  const mk = (overrides: Partial<BotGroupMemberView> & { botId: string; name: string }): BotGroupMemberView => ({
    avatar: '',
    avatarColor: '',
    status: 'active',
    ...overrides,
  });

  it('finds the original prefix across Greek sigma forms in the directory and mention picker', () => {
    const prefix = mk({ botId: 'prefix', name: 'ΚΟΣΜΟΣ' });
    const exact = mk({ botId: 'exact', name: 'κος' });
    const other = mk({ botId: 'other', name: 'ΚΟΤ' });
    const roster = [prefix, other, exact];
    const directory = createBotGroupMemberSearch(roster, member => member.name);
    const mentions = createBotGroupMentionSearch(roster);

    for (const query of ['ΚΟΣ', 'κοσ', 'κος']) {
      expect(directory(query)).toEqual([exact, prefix]);
      expect(mentions(query)).toEqual([exact, prefix]);
    }
  });

  it('matches a sigma at the end of a copied alias prefix without changing the name', () => {
    const member = { ...mk({ botId: 'alias', name: 'Team' }), aliases: ['ΚΟΣΜΟΣ'] };
    const matches = createBotGroupMentionSearch([member])('ΚΟΣ');

    expect(matches).toEqual([member]);
    expect(matches[0]?.name).toBe('Team');
  });

  it('orders the group assistant, own and other buddies, managers including self, and other members', () => {
    const roster = [
      mk({ botId: 'h1', name: 'Alice', actorKind: 'human', role: 'member' }),
      mk({ botId: 'self-owner', name: 'Me', actorKind: 'human', role: 'owner', isSelf: true }),
      mk({ botId: 'other-bot', name: 'ss5 (whoissp)', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'admin-2', name: 'Timon', actorKind: 'human', role: 'admin' }),
      mk({ botId: 'my-bot', name: '小满', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true }),
      mk({ botId: 'owner', name: 'Chris', actorKind: 'human', role: 'owner' }),
      mk({ botId: 'admin-1', name: 'Bryan', actorKind: 'human', role: 'admin' }),
      mk({ botId: 'h2', name: 'Bob', actorKind: 'human', role: 'member' }),
    ];

    expect(sortBotGroupMentionCandidates(roster).map(member => member.botId)).toEqual([
      'cindy', 'my-bot', 'other-bot', 'owner', 'admin-2', 'admin-1', 'h1', 'h2', 'self-owner',
    ]);
    expect(roster.map(member => [member.botId, botGroupMentionMemberRoleBadge(member)])).toEqual([
      ['h1', null],
      ['self-owner', 'owner'],
      ['other-bot', 'buddy'],
      ['admin-2', 'admin'],
      ['my-bot', 'buddy'],
      ['cindy', 'assistant'],
      ['owner', 'owner'],
      ['admin-1', 'admin'],
      ['h2', null],
    ]);
    expect(botGroupMentionMemberRoleBadge(mk({ botId: 'legacy-bot', name: 'Bot', actorKind: 'bot', role: 'owner' }))).toBe('buddy');
    expect(botGroupMentionMemberRoleBadge(mk({ botId: 'cindy', name: 'Cindy', assistant: true, isOwned: true, role: 'admin' }))).toBe('assistant');
  });

  it('collects thread and main-group mention context including plain-text topic subjects without false namesake noise', () => {
    const roster = [
      mk({ botId: 'self', actorId: 'self', name: 'Chris', actorKind: 'human', isSelf: true, role: 'owner' }),
      mk({ botId: 'cindy', actorId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true }),
      mk({ botId: 'my-cindy', actorId: 'my-cindy', name: 'Cindy (Chris)', displayName: 'Cindy', ownerName: 'Chris', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'alice-cindy', actorId: 'alice-cindy', name: 'Cindy (Alice)', displayName: 'Cindy', ownerName: 'Alice', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'bob-cindy', actorId: 'bob-cindy', name: 'Cindy (Bob)', displayName: 'Cindy', ownerName: 'Bob', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'alice', actorId: 'alice', name: 'Alice', actorKind: 'human', role: 'member' }),
      mk({ botId: 'bob', actorId: 'bob', name: 'Bob', actorKind: 'human', role: 'member' }),
      mk({ botId: 'charlie', actorId: 'charlie', name: '王明', actorKind: 'human', role: 'member' }),
      mk({ botId: 'echo', actorId: 'echo', name: 'Echo', actorKind: 'bot', isOwned: false }),
    ];

    const threadIds = collectBotGroupMentionContextIds(roster, {
      mode: 'thread',
      quoteAuthorBotId: 'bob',
      activeSpeakerIds: ['echo'],
      rootMessage: {
        authorBotId: 'self',
        title: '和王明对齐 Cindy 发布计划',
        content: '先讨论核心方案',
        mentions: { all: false, botIds: [] },
      },
      messages: [
        { authorBotId: 'alice', content: '我先看下', mentions: { all: false, botIds: ['alice-cindy'] } },
      ],
    });
    expect(threadIds).toEqual(['bob', 'echo', 'alice', 'alice-cindy', 'charlie']);

    const groupIds = collectBotGroupMentionContextIds(roster, {
      mode: 'group',
      topicText: '关于王明的需求评审',
      messages: [
        { authorBotId: 'self', content: '大家看下 Cindy 的回复', mentions: { all: false, botIds: [] } },
      ],
    });
    expect(groupIds).toEqual(['charlie']);
  });

  it('ranks group Cindy and own Cindy ahead of other peers Cindys across prefix, inner, and displayName queries', () => {
    const roster = sortBotGroupMentionCandidates([
      mk({ botId: 'alice-cindy', name: 'Cindy (Alice)', displayName: 'Cindy', ownerName: 'Alice', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'bob-cindy', name: 'Cindy (Bob)', displayName: 'Cindy', ownerName: 'Bob', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'chris-custom', name: 'Chris的Cindy', displayName: 'Cindy', ownerName: 'Chris', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'chris-nick', name: '小满', displayName: 'Cindy', nickname: '小满', ownerName: 'Chris', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true }),
      mk({ botId: 'chris', name: 'Chris', actorKind: 'human', role: 'member' }),
    ]);

    const search = createBotGroupMentionSearch(roster, { contextIds: ['bob-cindy'] });
    expect(search('cin').map(member => member.botId)).toEqual([
      'cindy',
      'chris-custom',
      'chris-nick',
      'bob-cindy',
      'alice-cindy',
    ]);
    const ownerVsHuman = createBotGroupMentionSearch(sortBotGroupMentionCandidates([
      mk({ botId: 'chris-cindy', name: 'Cindy (Chris)', displayName: 'Cindy', ownerName: 'Chris', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'chris', name: 'Chris', actorKind: 'human', role: 'member' }),
    ]));
    expect(ownerVsHuman('chr').map(member => member.botId)).toEqual(['chris', 'chris-cindy']);
  });

  it('places recommended context members first on empty @ and keeps own/group Cindy ahead of @allBots', () => {
    const roster = sortBotGroupMentionCandidates([
      mk({ botId: 'h1', name: 'Alice', actorKind: 'human', role: 'member' }),
      mk({ botId: 'h2', name: 'Bob', actorKind: 'human', role: 'member' }),
      mk({ botId: 'my-bot', name: 'Cindy (Chris)', actorKind: 'bot', isOwned: true }),
      mk({ botId: 'other-bot', name: 'Cindy (Alice)', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true }),
    ]);
    const options = botGroupMentionOptions(
      roster,
      '',
      { all: '所有人', allBots: '所有伙伴' },
      { mode: 'thread', contextIds: ['h2'] },
    );
    expect(options.map(option => option.kind === 'member' ? option.member.botId : option.kind)).toEqual([
      'h2',
      'cindy',
      'my-bot',
      'allBots',
      'other-bot',
      'all',
      'h1',
    ]);
    expect(options[0]?.recommended).toBe('thread');
    expect(options[1]?.dividerBefore).toBe(true);
    expect(options[2]?.kind === 'member' && options[2].ownBuddy).toBe(true);
    expect(options[5]?.dividerBefore).toBe(true);
  });

  it('keeps legacy local-group member order', () => {
    const localBots = [
      mk({ botId: 'mimi', name: '咪咪' }),
      mk({ botId: 'abu', name: '阿布' }),
      mk({ botId: 'xiaoman', name: '小满' }),
    ];
    expect(sortBotGroupMentionCandidates(localBots).map(member => member.botId)).toEqual(['mimi', 'abu', 'xiaoman']);
  });
});

describe('group members directory sorting', () => {
  const mk = (overrides: Partial<BotGroupMemberView> & { botId: string; name: string }): BotGroupMemberView => ({
    avatar: '',
    avatarColor: '',
    status: 'active',
    ...overrides,
  });

  it('orders owner, admins, group Cindy, own buddies, other AI/buddies, and humans stably', () => {
    const roster = Object.freeze([
      mk({ botId: 'h1', name: 'Timon', actorKind: 'human', role: 'member' }),
      mk({ botId: 'other-bot-1', name: 'ss5 (whoissp)', actorKind: 'bot', isOwned: false }),
      mk({ botId: 'self-admin', name: 'Me Admin', actorKind: 'human', role: 'admin', isSelf: true }),
      mk({ botId: 'integration-ai', name: 'CI Helper', actorKind: 'integration', isOwned: false }),
      mk({ botId: 'my-bot-paused', name: '小满', actorKind: 'bot', isOwned: true, status: 'paused' }),
      mk({ botId: 'guest', name: 'Guest', actorKind: 'human', role: 'guest' }),
      mk({ botId: 'cindy', name: 'Cindy', actorKind: 'bot', assistant: true, role: 'admin' }),
      mk({ botId: 'owner', name: 'Chris', actorKind: 'human', role: 'owner' }),
      mk({ botId: 'legacy-owner-bot', name: 'OldBot', actorKind: 'bot', isOwned: false, role: 'owner' }),
      mk({ botId: 'my-bot-2', name: '阿布', actorKind: 'bot', isOwned: true, role: 'owner' }),
      mk({ botId: 'admin-2', name: 'Bryan', actorKind: 'human', role: 'admin' }),
      mk({ botId: 'h2', name: 'BigOrange', actorKind: 'human', role: 'member' }),
    ]);

    expect(sortBotGroupMembers(roster).map(member => member.botId)).toEqual([
      'owner',
      'self-admin',
      'admin-2',
      'cindy',
      'my-bot-paused',
      'my-bot-2',
      'other-bot-1',
      'integration-ai',
      'legacy-owner-bot',
      'h1',
      'guest',
      'h2',
    ]);
  });

  it('keeps self in its role tier, preserves legacy local order, and handles 0/1 inputs without mutating', () => {
    const selfMemberRoster = [
      mk({ botId: 'h1', name: 'Alice', actorKind: 'human', role: 'member' }),
      mk({ botId: 'self-member', name: 'Me', actorKind: 'human', role: 'member', isSelf: true }),
      mk({ botId: 'h2', name: 'Bob', actorKind: 'human', role: 'member' }),
      mk({ botId: 'self-owner', name: 'OwnerMe', actorKind: 'human', role: 'owner', isSelf: true }),
    ];
    expect(sortBotGroupMembers(selfMemberRoster).map(member => member.botId)).toEqual([
      'self-owner', 'h1', 'self-member', 'h2',
    ]);

    const localBots = [
      mk({ botId: 'mimi', name: '咪咪' }),
      mk({ botId: 'abu', name: '阿布' }),
      mk({ botId: 'xiaoman', name: '小满' }),
    ];
    expect(sortBotGroupMembers(localBots).map(member => member.botId)).toEqual(['mimi', 'abu', 'xiaoman']);
    expect(sortBotGroupMembers([])).toEqual([]);
    const single = [localBots[0]!];
    const sortedSingle = sortBotGroupMembers(single);
    expect(sortedSingle).toEqual(single);
    expect(sortedSingle).not.toBe(single);
  });
});

it('clears retained historical thread unreads when readSeq covers unread.latest below a newer self lastReplySeq', () => {
  const row: BotGroupThreadSummary = {
    rootId: 'root-self-tail',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Topic ending with my own reply',
    rootCreatedAt: 1_000,
    replyCount: 3,
    following: true,
    participated: true,
    mentionedMe: true,
    unread: { count: 2, mentioned: true, latest: 90 },
    lastReplySeq: '100',
    lastReply: { authorName: 'Me', text: 'Done', createdAt: 2_000 },
  };
  const readAt90 = botGroupThreadReadSignature([{ thread_key: 'root-self-tail', read_seq: '90', following: true }]);
  const readAt89 = botGroupThreadReadSignature([{ thread_key: 'root-self-tail', read_seq: '89', following: true }]);

  const stillUnread = mergeBotGroupLiveThreadOverlay([row], [], 'mine', false, readAt89);
  expect(stillUnread[0]?.unread).toEqual({ count: 2, mentioned: true, latest: 90 });

  const cleared = mergeBotGroupLiveThreadOverlay([row], [], 'mine', false, readAt90);
  expect(cleared[0]?.unread).toEqual({ count: 0, mentioned: false });
});

it('resets pagination on a mention read while the first older page is still in flight', () => {
  const head: BotGroupThreadSummary = {
    rootId: 'root-head',
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: 'Head topic',
    rootCreatedAt: 2_000,
    replyCount: 1,
    following: true,
    participated: true,
    unread: { count: 0, mentioned: false },
    lastReplySeq: '100',
    lastReply: { authorName: 'Alice', text: 'Latest', createdAt: 2_000 },
  };
  const merged = mergeBotGroupServerThreadHeadPage(
    { items: [head], olderItems: [], hasMore: true, nextBefore: '100', loadingMore: true },
    { threads: [head], hasMore: true, nextBefore: '100' },
    { threadReadChange: { before: undefined, after: '#message-1' } },
  );
  expect(merged.paginationReset).toBe(true);
});

it('revalidates partial cursor advances on retained and in-flight thread pages', () => {
  const row = (rootId: string, lastReplySeq: string, unread: BotGroupThreadSummary['unread']): BotGroupThreadSummary => ({
    rootId, rootAuthorName: 'Alice', rootAuthorBotId: null, rootText: rootId,
    replyCount: 3, lastReplySeq, lastReply: null, unread,
  });
  const head = row('head', '120', { count: 0, mentioned: false });
  const older = row('older', '100', { count: 3, mentioned: true, latest: 100 });
  const previous = { items: [head, older], olderItems: [older], hasMore: false, nextBefore: null };
  const fresh = { threads: [head], hasMore: true, nextBefore: '120' };
  const before = 'older:80:0';
  const after = 'older:90:0';

  expect(mergeBotGroupServerThreadHeadPage(previous, fresh, { threadReadChange: { before, after } })).toMatchObject({
    items: [head], olderItems: [], hasMore: true, nextBefore: '120', paginationReset: true,
  });
  expect(mergeBotGroupServerThreadHeadPage(
    { ...previous, items: [head], olderItems: [], loadingMore: true }, fresh, { threadReadChange: { before, after } },
  ).paginationReset).toBe(true);
  expect(mergeBotGroupServerThreadHeadPage(previous, fresh, {
    threadReadChange: { before, after: 'older:100:0' },
  }).paginationReset).toBe(false);
  expect(mergeBotGroupServerThreadHeadPage(previous, fresh, {
    threadReadChange: { before, after: 'older:80:0|other:90:0' },
  }).olderItems).toEqual([older]);
});

it('resets pagination when a head-window thread disappears from fresh head so demoted threads remain reachable', () => {
  const row = (seq: number): BotGroupThreadSummary => ({
    rootId: `root-${seq}`,
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: `Topic ${seq}`,
    rootCreatedAt: seq * 1_000,
    replyCount: 2,
    following: false,
    participated: false,
    unread: { count: 0, mentioned: false },
    lastReplySeq: String(seq),
    lastReply: { authorName: 'Alice', text: `Reply ${seq}`, createdAt: seq * 1_000 },
  });
  const headOld = [row(100), row(99), row(80)];
  const tailOld = [row(70), row(61)];
  const freshHead = [row(99), row(80)];

  const merged = mergeBotGroupServerThreadHeadPage(
    { items: [...headOld, ...tailOld], olderItems: tailOld, hasMore: false, nextBefore: null },
    { threads: freshHead, hasMore: true, nextBefore: '80' },
  );
  expect(merged.paginationReset).toBe(true);
  expect(merged.hasMore).toBe(true);
  expect(merged.nextBefore).toBe('80');
  expect(merged.items.map(item => item.rootId)).toEqual(['root-99', 'root-80']);
  expect(merged.olderItems).toEqual([]);
});

it('evicts deleted historical thread roots from preserved older pages and live overlay', () => {
  const row = (seq: number): BotGroupThreadSummary => ({
    rootId: `root-${seq}`,
    rootAuthorName: 'Alice',
    rootAuthorBotId: 'alice',
    rootText: `Topic ${seq}`,
    rootCreatedAt: seq * 1_000,
    replyCount: 2,
    following: false,
    participated: false,
    unread: { count: 0, mentioned: false },
    lastReplySeq: String(seq),
    lastReply: { authorName: 'Alice', text: `Reply ${seq}`, createdAt: seq * 1_000 },
  });
  const head = [row(100), row(81)];
  const tail = [row(70), row(61)];
  const mutSig = botGroupThreadMutationSignature('120', ['root-70']);
  const deleted = botGroupDeletedThreadRootIds(mutSig);

  const merged = mergeBotGroupServerThreadHeadPage(
    { items: [...head, ...tail], olderItems: tail, hasMore: false, nextBefore: null },
    { threads: head, hasMore: true, nextBefore: '81' },
    { deletedRootIds: deleted },
  );
  expect(merged.paginationReset).toBe(false);
  expect(merged.items.map(item => item.rootId)).toEqual(['root-100', 'root-81', 'root-61']);
  expect(merged.olderItems.map(item => item.rootId)).toEqual(['root-61']);

  const overlaid = mergeBotGroupLiveThreadOverlay([...head, ...tail], [], 'all', false, undefined, undefined, mutSig);
  expect(overlaid.map(item => item.rootId)).toEqual(['root-100', 'root-81', 'root-61']);

  const tombstone = { ...row(70), rootDeleted: true as const, rootText: '' };
  const refreshed = mergeBotGroupServerThreadHeadPage(merged, { threads: [tombstone], hasMore: false, nextBefore: null }, { deletedRootIds: deleted });
  expect(refreshed.items).toEqual([tombstone]);
  expect(mergeBotGroupLiveThreadOverlay([row(70)], [tombstone], 'all', true, undefined, undefined, mutSig)).toEqual([tombstone]);
});

it('groups only viewer-relevant runtime failures onto live source messages', () => {
  const members = [
    { botId: 'my-bot', actorId: 'my-bot', assistant: false, isOwned: true },
    { botId: 'peer-bot', actorId: 'peer-bot', assistant: false, isOwned: false },
    { botId: 'group-cindy', actorId: 'group-cindy', assistant: true, isOwned: false },
  ];
  const messages = [
    { id: 'm-self', authorKind: 'user' as const, isSelf: true, deleted: false },
    { id: 'm-peer-mine', authorKind: 'user' as const, isSelf: false, deleted: false },
    { id: 'm-peer-other', authorKind: 'user' as const, isSelf: false, deleted: false },
    { id: 'm-plan-own', authorKind: 'user' as const, isSelf: false, deleted: false },
    { id: 'm-deleted', authorKind: 'user' as const, isSelf: true, deleted: true },
  ];
  const failures = [
    { executionId: 'e1', epoch: 1, sourceMessageId: 'm-self', botId: 'group-cindy', botName: 'Cindy', code: 'AUTH_REQUIRED' as const, planId: null },
    { executionId: 'e2', epoch: 1, sourceMessageId: 'm-peer-mine', botId: 'my-bot', botName: '小满', code: 'RUNTIME_TIMEOUT' as const, planId: null },
    { executionId: 'e3', epoch: 1, sourceMessageId: 'm-peer-other', botId: 'peer-bot', botName: 'PeerBot', code: 'RUNTIME_ERROR' as const, planId: null },
    { executionId: 'e4', epoch: 1, sourceMessageId: 'm-peer-other', botId: 'group-cindy', botName: 'Cindy', code: 'RUNTIME_ERROR' as const, planId: null },
    { executionId: 'e5', epoch: 1, sourceMessageId: 'm-deleted', botId: 'my-bot', botName: '小满', code: 'RUNTIME_ERROR' as const, planId: null },
    { executionId: 'e6', epoch: 1, sourceMessageId: 'm-plan-own', botId: 'peer-bot', botName: 'PeerBot', code: 'RUNTIME_TIMEOUT' as const, planId: 'plan-1', requesterId: 'peer-actor', planCreatorId: 'self-actor' },
  ];
  const grouped = groupOwnBotGroupMessageFailures(messages, failures, members, 'self-actor');
  expect([...grouped.keys()]).toEqual(['m-self', 'm-peer-mine', 'm-plan-own']);
  expect(grouped.get('m-self')?.map(f => f.executionId)).toEqual(['e1']);
  expect(grouped.get('m-peer-mine')?.map(f => f.executionId)).toEqual(['e2']);
  expect(grouped.get('m-plan-own')?.map(f => f.executionId)).toEqual(['e6']);
  expect(grouped.has('m-peer-other')).toBe(false);
  expect(grouped.has('m-deleted')).toBe(false);
});

describe('topic mode pure rules and permissions', () => {
  it('limits edits by code point before normalizing whitespace for submission', () => {
    const title = '🚀'.repeat(80);
    expect(limitBotGroupTopicTitleEdit(title + '界')).toBe(title);
    expect(limitBotGroupTopicTitleEdit('  a  b ')).toBe('  a  b ');
    expect(limitBotGroupTopicTitleEdit('界'.repeat(79) + '🚀x')).toBe('界'.repeat(79) + '🚀');
    expect(limitBotGroupTopicTitleEdit('a\uD800b\uDC00')).toBe('ab');
    expect(limitBotGroupTopicTitleEdit('🚀'.repeat(40) + 'e\u0301')).toBe('🚀'.repeat(40) + 'e\u0301');
  });

  it('preserves text outside a replacement even with repeated characters and a long paste', () => {
    const prefix = '字'.repeat(77);
    const before = prefix + '甲乙🚀';
    expect(limitBotGroupTopicTitleEdit(prefix + '🍇'.repeat(5000) + '🚀', before)).toBe(prefix + '🍇🍇🚀');
    expect(limitBotGroupTopicTitleEdit(prefix + '新甲乙🚀', before)).toBe(before);
    expect(limitBotGroupTopicTitleEdit(prefix + '甲新乙🚀', before, '甲乙🚀')).toBe(before);
    expect(limitBotGroupTopicTitleEdit(prefix + '新乙丙🚀', before, '')).toBe(prefix + '新乙丙');
  });

  it.each([
    [null, null],
    ['   \n\t  ', null],
    ['  Q4\n\nLaunch   Plan  ', 'Q4 Launch Plan'],
    ['🚀'.repeat(BOT_GROUP_TOPIC_TITLE_MAX_CHARS + 5), '🚀'.repeat(BOT_GROUP_TOPIC_TITLE_MAX_CHARS)],
  ] as const)('normalizes topic title %j to %j', (raw, expected) => {
    expect(normalizeBotGroupTopicTitle(raw)).toBe(expected);
  });

  it.each([
    [{ chatMode: 'standard', sourceMessageId: 'm1', sourceThreadRootId: null }, null],
    [{ chatMode: 'standard', sourceMessageId: 'm2', sourceThreadRootId: 'm1' }, 'm1'],
    [{ chatMode: 'topic', sourceMessageId: 'm1', sourceThreadRootId: null }, 'm1'],
    [{ chatMode: 'topic', sourceMessageId: 'm2', sourceThreadRootId: 'm1' }, 'm1'],
    [{ chatMode: 'standard', sourceMessageId: 'm1', sourceThreadRootId: null, targetThreadRootId: 'm1' }, 'm1'],
    [{ chatMode: 'topic', sourceMessageId: 'm1', sourceThreadRootId: null, targetThreadRootId: null }, null],
  ] as const)('resolves effective thread root for %j', (input, expected) => {
    expect(resolveBotGroupEffectiveThreadRootId(input)).toBe(expected);
  });

  it.each([
    [{ chatMode: 'standard', topicPostPermission: 'managers', viewerRole: 'member' }, true],
    [{ chatMode: 'topic', topicPostPermission: 'all', viewerRole: 'member' }, true],
    [{ chatMode: 'topic', topicPostPermission: 'managers', viewerRole: 'member' }, false],
    [{ chatMode: 'topic', topicPostPermission: 'managers', viewerRole: 'admin' }, true],
    [{ chatMode: 'topic', topicPostPermission: 'managers', viewerRole: 'owner' }, true],
  ] as const)('enforces new topic post permission %j', (input, expected) => {
    expect(canPostNewBotGroupTopic(input)).toBe(expected);
  });

  it.each([
    [{ supportsMessageDelete: false, viewerActorId: 'u1', viewerRole: 'owner', messageAuthorId: 'u1', messageAuthorKind: 'human' }, false],
    [{ supportsMessageDelete: true, viewerActorId: 'u1', viewerRole: 'owner', messageAuthorId: 'u1', messageOrigin: 'system', messageAuthorKind: 'system' }, false],
    [{ supportsMessageDelete: true, viewerActorId: 'u1', viewerRole: 'member', messageAuthorId: 'u1', messageAuthorKind: 'human' }, true],
    [{ supportsMessageDelete: true, viewerActorId: 'u1', viewerRole: 'member', messageAuthorId: 'u2', messageAuthorRole: 'member', messageAuthorKind: 'human' }, false],
    [{ supportsMessageDelete: true, viewerActorId: 'adm', viewerRole: 'admin', messageAuthorId: 'u2', messageAuthorRole: 'member', messageAuthorKind: 'human' }, true],
    [{ supportsMessageDelete: true, viewerActorId: 'adm', viewerRole: 'admin', messageAuthorId: 'bot1', messageAuthorRole: 'member', messageAuthorKind: 'bot' }, true],
    [{ supportsMessageDelete: true, viewerActorId: 'adm', viewerRole: 'admin', messageAuthorId: 'own', messageAuthorRole: 'owner', messageAuthorKind: 'human' }, false],
    [{ supportsMessageDelete: true, viewerActorId: 'adm', viewerRole: 'admin', messageAuthorId: 'adm2', messageAuthorRole: 'admin', messageAuthorKind: 'human' }, false],
    [{ supportsMessageDelete: true, viewerActorId: 'own', viewerRole: 'owner', messageAuthorId: 'adm', messageAuthorRole: 'admin', messageAuthorKind: 'human' }, true],
  ] as const)('enforces message deletion authority %j', (input, expected) => {
    expect(canDeleteBotGroupMessage(input)).toBe(expected);
  });

  it('disables thread-share in topic mode and exposes topic-mode error variants and headline', () => {
    expect(isBotGroupThreadShareAllowed('standard')).toBe(true);
    expect(isBotGroupThreadShareAllowed('topic')).toBe(false);
    expect(botGroupMessageHeadline({ title: '  Release Checklist  ', content: 'Body text' })).toBe('Release Checklist');
    expect(botGroupMessageHeadline({ title: '   ', content: 'Body text' })).toBe('Body text');
    expect(botGroupErrorVariant('TOPIC_POST_FORBIDDEN')).toBe('topicPostForbidden');
    expect(botGroupErrorVariant('THREAD_SHARE_FORBIDDEN')).toBe('threadShareForbidden');
    expect(botGroupErrorVariant('TOPIC_ROOT_DELETED')).toBe('topicRootDeleted');
    expect(botGroupErrorVariant('MESSAGE_DELETE_FORBIDDEN')).toBe('messageDeleteForbidden');
    expect(botGroupErrorVariant('SLOWMODE_LIMITED')).toBe('slowmodeLimited');
    expect(botGroupErrorVariant('TOPIC_LOCKED')).toBe('topicLocked');
    expect(botGroupErrorVariant('TOPIC_LOCK_FORBIDDEN')).toBe('topicLockForbidden');
  });

  it('normalizes slowmode intervals, exempts managers/bots, separates topic_post vs message scopes, and computes cooldowns', () => {
    expect(normalizeBotGroupSlowmodeSeconds(undefined)).toBe(0);
    expect(normalizeBotGroupSlowmodeSeconds(-5)).toBe(0);
    expect(normalizeBotGroupSlowmodeSeconds(12.9)).toBe(12);
    expect(normalizeBotGroupSlowmodeSeconds(BOT_GROUP_SLOWMODE_MAX_SECONDS + 99)).toBe(BOT_GROUP_SLOWMODE_MAX_SECONDS);

    expect(isBotGroupSlowmodeExempt('owner', 'human')).toBe(true);
    expect(isBotGroupSlowmodeExempt('admin', 'human')).toBe(true);
    expect(isBotGroupSlowmodeExempt('member', 'bot')).toBe(true);
    expect(isBotGroupSlowmodeExempt('member', 'integration')).toBe(true);
    expect(isBotGroupSlowmodeExempt('member', 'human')).toBe(false);

    const base = { supportsSlowmode: true, chatMode: 'topic' as const, slowmodeSeconds: 10, topicPostSlowmodeSeconds: 300 };
    expect(activeBotGroupSlowmodeSeconds({ ...base, threadRootId: null, viewerRole: 'member', viewerActorKind: 'human' })).toBe(300);
    expect(activeBotGroupSlowmodeSeconds({ ...base, threadRootId: 'root-1', viewerRole: 'member', viewerActorKind: 'human' })).toBe(10);
    expect(activeBotGroupSlowmodeSeconds({ ...base, chatMode: 'standard', threadRootId: null, viewerRole: 'member', viewerActorKind: 'human' })).toBe(10);
    expect(activeBotGroupSlowmodeSeconds({ ...base, threadRootId: null, viewerRole: 'admin', viewerActorKind: 'human' })).toBe(0);
    expect(activeBotGroupSlowmodeSeconds({ ...base, supportsSlowmode: false, threadRootId: null, viewerRole: 'member', viewerActorKind: 'human' })).toBe(0);

    expect(computeBotGroupSlowmodeCooldownMs({ intervalSeconds: 30, lastSentAt: 10_000, now: 18_000 })).toBe(22_000);
    expect(computeBotGroupSlowmodeCooldownMs({ intervalSeconds: 30, lastSentAt: 10_000, serverRetryAt: 55_000, now: 18_000 })).toBe(37_000);
    expect(computeBotGroupSlowmodeCooldownMs({ intervalSeconds: 0, lastSentAt: 10_000, serverRetryAt: 55_000, now: 18_000 })).toBe(0);
  });

  it('caps from receipt across changes and respects newer local sends', () => {
    const first = { serverRetryAt: 70_000, limitReceivedAt: 10_000, lastSentAt: 13_000 };
    const shorter = reconcileBotGroupSlowmodeInterval(first, 30);
    expect(shorter.serverRetryAt).toBe(40_000);
    expect(reconcileBotGroupSlowmodeInterval(shorter, 60)).toBe(shorter);
    const final = reconcileBotGroupSlowmodeInterval(shorter, 10);
    expect(final.serverRetryAt).toBe(20_000);
    expect(computeBotGroupSlowmodeCooldownMs({ ...final, intervalSeconds: 10, now: 18_000 })).toBe(5_000);
    expect(reconcileBotGroupSlowmodeInterval(final, 0)).toEqual({ lastSentAt: 13_000 });
  });

  it('preserves a server deadline already within the shorter interval', () => {
    const fresh = { serverRetryAt: 19_000, limitReceivedAt: 10_000 };
    expect(reconcileBotGroupSlowmodeInterval(fresh, 10)).toBe(fresh);
  });

  it('enforces topic lock permissions across modes and preserves locked state when merging threads', () => {
    expect(canLockBotGroupTopic({ supportsTopicLock: false, chatMode: 'topic', viewerRole: 'owner', threadRootId: null })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'topic', viewerRole: 'member', threadRootId: null })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'topic', viewerRole: 'admin', threadRootId: 'root-1' })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'topic', viewerRole: 'admin', threadRootId: null, deleted: true })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'topic', viewerRole: 'admin', threadRootId: null, messageOrigin: 'system' })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'topic', viewerRole: 'admin', threadRootId: null, messageAuthorKind: 'human' })).toBe(true);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'standard', viewerRole: 'owner', threadRootId: null, messageAuthorKind: 'human', locked: false })).toBe(false);
    expect(canLockBotGroupTopic({ supportsTopicLock: true, chatMode: 'standard', viewerRole: 'owner', threadRootId: null, messageAuthorKind: 'bot', locked: true })).toBe(true);

    const serverThread: BotGroupThreadSummary = {
      rootId: 'r1', rootCreatedAt: 10, rootAuthorName: 'Ada', rootAuthorBotId: null, rootText: 'Hello',
      replyCount: 2, lastReplySeq: '2', lastReply: { authorName: 'Ada', text: 'Reply', createdAt: 20 },
      following: false, unread: { count: 0, mentioned: false },
    };
    const merged = mergeBotGroupLiveThreadOverlay([serverThread], [{ ...serverThread, locked: true }], 'all', false);
    expect(merged[0]?.locked).toBe(true);
  });

  it('enforces topic rename permissions for creator, owner, admin, legacy untitled topics, and standard mode fallback', () => {
    expect(canRenameBotGroupTopic({ supportsTopicRename: false, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1' })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'member', threadRootId: null, messageAuthorId: 'u1' })).toBe(true);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u2', viewerRole: 'member', threadRootId: null, messageAuthorId: 'u1' })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u2', viewerRole: 'admin', threadRootId: null, messageAuthorId: 'u-owner' })).toBe(true);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u-owner', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1' })).toBe(true);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: 'root-1', messageAuthorId: 'u1' })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1', deleted: true })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1', messageOrigin: 'system' })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'topic', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1', isSpecialCard: true })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'standard', viewerActorId: 'u1', viewerRole: 'owner', threadRootId: null, messageAuthorId: 'u1', title: null, entryMode: 'standard' })).toBe(false);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'standard', viewerActorId: 'u1', viewerRole: 'member', threadRootId: null, messageAuthorId: 'u1', title: '正式合同' })).toBe(true);
    expect(canRenameBotGroupTopic({ supportsTopicRename: true, chatMode: 'standard', viewerActorId: 'u2', viewerRole: 'admin', threadRootId: null, messageAuthorId: 'u1', title: null, entryMode: 'topic' })).toBe(true);
    expect(botGroupErrorVariant('TOPIC_RENAME_FORBIDDEN')).toBe('topicRenameForbidden');
    expect(botGroupErrorVariant('TOPIC_TITLE_REQUIRED')).toBe('topicTitleRequired');
  });

  it('resolves legacy existing-group switch boundaries, round-trip switches, and chat-mode change cards', () => {
    const card = buildBotGroupChatModeChangeCard('topic', 'Topic mode starts here', 'Ada');
    expect(readBotGroupChatModeChangeEvent({ content: [card], deleted: false })).toEqual({ chatMode: 'topic', actorName: 'Ada' });

    const switchedLegacy = resolveBotGroupTimelineEntryModes([
      { id: 'm1', serverSequence: '1' },
      { id: 'm2', serverSequence: '2' },
      { id: 'm3', serverSequence: '3' },
    ], { roomChatMode: 'topic', chatModeChangedSeq: '3' });
    expect(switchedLegacy.get('m1')).toBe('standard');
    expect(switchedLegacy.get('m2')).toBe('standard');
    expect(switchedLegacy.get('m3')).toBe('topic');

    const roundTrip = resolveBotGroupTimelineEntryModes([
      { id: 'm1', serverSequence: '1' },
      { id: 'ev1', serverSequence: '2', chatModeChange: { chatMode: 'topic', actorName: 'Ada' } },
      { id: 'm2', serverSequence: '3' },
      { id: 'ev2', serverSequence: '4', chatModeChange: { chatMode: 'standard', actorName: 'Ada' } },
      { id: 'm3', serverSequence: '5' },
    ], { roomChatMode: 'standard', chatModeChangedSeq: '4' });
    expect(roundTrip.get('m1')).toBe('standard');
    expect(roundTrip.get('m2')).toBe('topic');
    expect(roundTrip.get('m3')).toBe('standard');

    const oldServer = resolveBotGroupTimelineEntryModes([
      { id: 'm1', serverSequence: '1' },
    ], { roomChatMode: 'topic' });
    expect(oldServer.get('m1')).toBe('topic');
  });
});

describe('botGroupRichAnswerMentions', () => {
  const member = (status: BotGroupMemberView['status']): BotGroupMemberView =>
    ({ botId: 'mimi', name: 'Mimi', avatar: '', avatarColor: '', status });
  const empty = { all: false, botIds: [] };

  it('targets only an active bot author who is still in the group', () => {
    expect(botGroupRichAnswerMentions({ authorKind: 'bot', authorBotId: 'mimi', members: [member('active')] }))
      .toEqual({ all: false, botIds: ['mimi'] });
    expect(botGroupRichAnswerMentions({ authorKind: 'bot', authorBotId: 'mimi', members: [] })).toEqual(empty);
    expect(botGroupRichAnswerMentions({ authorKind: 'bot', authorBotId: 'mimi', members: [member('paused')] })).toEqual(empty);
  });

  it('stays empty in direct chats and for non-bot authors', () => {
    const members = [member('active')];
    expect(botGroupRichAnswerMentions({ direct: true, authorKind: 'bot', authorBotId: 'mimi', members })).toEqual(empty);
    expect(botGroupRichAnswerMentions({ authorKind: 'user', authorBotId: 'mimi', members })).toEqual(empty);
    expect(botGroupRichAnswerMentions({ authorKind: 'bot', authorBotId: null, members })).toEqual(empty);
  });

  it('does not target a disabled group assistant', () => {
    const assistant = { ...member('active'), assistant: true };
    expect(botGroupRichAnswerMentions({ assistantEnabled: false, authorKind: 'bot', authorBotId: 'mimi', members: [assistant] })).toEqual(empty);
    expect(botGroupRichAnswerMentions({ assistantEnabled: true, authorKind: 'bot', authorBotId: 'mimi', members: [assistant] }))
      .toEqual({ all: false, botIds: ['mimi'] });
  });
});
