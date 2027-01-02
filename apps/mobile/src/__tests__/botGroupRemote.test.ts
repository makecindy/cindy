import { describe, expect, it, vi } from 'vitest';
import { groupExecutionVisualFixture } from '@/debug/groupExecutionVisualFixture';
import { getRemoteResource } from '@/device-link/remoteResources';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { botGroupComposerPlanState, botGroupPlanStepState, chatGroupMembership, openBotGroupPlan } from '@cindy/maker-shared/botGroupPresentation';
import { canStopBotGroupSpeaker, resolveBotGroupTimelineEntryModes } from '@cindy/maker-shared/botGroupChat';
import {
  botGroupChatDataFromResource,
  botGroupErrorCode,
  botGroupMemberAvatar,
  botGroupAvatarMembers,
  botGroupMemberLinks,
  createdBotGroupId,
  hasBotGroupCollection,
  nextBotGroupSendAttempt,
  orderedBotGroups,
  parseBotGroupChatData,
  canManageBotGroup,
} from '@/session/botGroupRemote';
import { BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE } from '@cindy/maker-shared/botGroupChat';

function chatData(overrides: Record<string, unknown> = {}) {
  return {
    id: 'g1', name: '官网介绍页', replyMode: 'all', speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active' },
      { botId: 'abu', name: '阿布', avatar: 'cindy://avatar/preset/dash', avatarColor: 'blue', status: 'paused' },
    ],
    organizerBotId: 'mimi', projectDir: '/Users/me/site', projectDirName: 'site',
    lastMessage: { authorKind: 'bot', authorName: '阿布', preview: '写好了', createdAt: 50 },
    speakingBotIds: [], planningBotId: null, openPlan: { id: 'p1', status: 'waiting', currentStep: 0, stepCount: 2, currentBotName: '咪咪', currentStepStatus: 'done' },
    createdAt: 1, updatedAt: 40,
    messages: [
      { id: 'm2', sequence: 2, kind: 'plan', authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '', mentions: { all: false, botIds: [] }, noticeCode: null, planId: 'p1', files: [], createdAt: 20 },
      { id: 'm1', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: null, authorName: '', content: '做个页面', mentions: { all: true, botIds: ['mimi', 7] }, noticeCode: null, planId: null, files: [], createdAt: 10 },
      { id: 'm3', sequence: 3, kind: 'future-kind', authorKind: 'bot', authorBotId: 'abu', authorName: '阿布', content: 'x', createdAt: 30 },
      { id: 'm4', sequence: 4, kind: 'notice', authorKind: 'system', authorBotId: 'abu', authorName: '阿布', content: 'fallback', noticeCode: 'something-new', planId: null, files: 'nope', createdAt: 40 },
      'garbage',
    ],
    hasMoreBefore: true,
    round: { status: 'running', speakers: [{ botId: 'abu', sessionId: 's1', activity: 'step' }, { botId: 5 }], canContinue: false },
    plans: [
      { id: 'p1', status: 'waiting', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: 0, workDir: '/Users/me/site/.cindy-worktrees/x', branch: 'cindy/x', createdAt: 1, updatedAt: 2,
        steps: [
          { position: 0, botId: 'mimi', botName: '咪咪', task: '想清楚', status: 'done' },
          { position: 1, botId: 'abu', botName: '阿布', task: '写代码', status: 'pending' },
        ] },
      { id: 'p0', status: 'done', organizerBotId: 'mimi', organizerName: '咪咪', currentStep: 0, steps: [{ position: 0, botId: 'mimi', task: 'x', status: 'weird' }] },
    ],
    ...overrides,
  };
}

it('preserves the exact main read sequence received from the computer', () => {
  expect(parseBotGroupChatData(chatData({ readSequence: '9007199254740993' }))?.readSequence).toBe('9007199254740993');
  expect(parseBotGroupChatData(chatData({ readSequence: '0' }))?.readSequence).toBe('0');
  expect(parseBotGroupChatData(chatData({ readSequence: 'invalid' }))?.readSequence).toBeUndefined();
});

describe('parseBotGroupChatData', () => {
  it('preserves valid plugin cards on remote messages and requires explicit support for sending', () => {
    const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
      data: { pluginId: 'c' + '1'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' };
    const message = { id: 'card', sequence: 1, kind: 'message', authorKind: 'user', authorName: '', content: '', createdAt: 10 };
    const parse = (card: unknown) => parseBotGroupChatData(chatData({ supportsPluginCards: true, messages: [{ ...message, pluginCard: card }] }));
    expect(parse(pluginCard)?.messages[0]?.pluginCard).toEqual(pluginCard);
    expect(parse(pluginCard)?.supportsPluginCards).toBe(true);
    expect(parse({ ...pluginCard, namespace: 'other' })?.messages[0]?.pluginCard).toBeUndefined();
    expect(parseBotGroupChatData(chatData({}))?.supportsPluginCards).not.toBe(true);
  });

  it('accepts the cloud read-only primitive and keeps the explicit no-execution marker', () => {
    const parsed = botGroupChatDataFromResource({ blocks: [{ id: 'chat', primitive: BOT_GROUP_READ_ONLY_PRIMITIVE,
      fallbackMarkdown: 'History', data: chatData({ supportsGroupExecution: false }) }] });
    expect(parsed?.supportsGroupExecution).toBe(false);
  });
  it.each([[true, true], [false, false], [undefined, false], ['true', false]])(
    'for the cloud execution primitive parses capability %s as %s', (wire, expected) => {
      const parsed = botGroupChatDataFromResource({ blocks: [{ id: 'chat', primitive: BOT_GROUP_EXECUTION_PRIMITIVE,
        fallbackMarkdown: 'History', data: chatData({ supportsGroupExecution: wire }) }] });
      expect(parsed?.supportsGroupExecution).toBe(expected);
    });
  it.each([[true, true, true], [true, false, false], [undefined, true, false], ['true', true, false]])(
    'preserves public Cindy stop ownership through remote parsing (assistant=%s, mine=%s)', (assistant, isSelfRequested, allowed) => {
      const parsed = parseBotGroupChatData(chatData({ serverBacked: true, supportsOwnedStop: true,
        members: [{ botId: 'public-cindy', name: 'Cindy', assistant, isOwned: false }],
        round: { status: 'running', canStop: true, canContinue: false, speakers: [
          { botId: 'public-cindy', sessionId: null, executionId: 'public-run', activity: 'reply', isSelfRequested },
        ] },
      }))!;
      expect(canStopBotGroupSpeaker(parsed, parsed.round.speakers[0]!)).toBe(allowed);
    });

  it.each([
    ['RUNTIME_TIMEOUT', 'unclaimed_timeout', 'unclaimed_timeout'],
    ['RUNTIME_TIMEOUT', 'future-reason', undefined],
    ['RUNTIME_TIMEOUT', undefined, undefined],
    ['AUTH_REQUIRED', 'unclaimed_timeout', undefined],
  ])('preserves only the public reason matching the error (%s, %s)', (code, reason, expected) => {
    const parsed = parseBotGroupChatData(chatData({ messages: [{ id: 'failure', sequence: 1,
      kind: 'notice', authorKind: 'system', authorName: 'Bot', content: '', createdAt: 1,
      runtimeFailureCode: code, runtimeFailureReason: reason }] }))!;
    expect(parsed.messages[0].runtimeFailureReason).toBe(expected);
  });

  it.each([BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE])(
    'keeps mode boundaries and the historical topic segment in %s', primitive => {
      const notice = { kind: 'notice', authorKind: 'system', threadRootId: null, createdAt: 1, content: 'Fallback' };
      const post = { kind: 'message', authorKind: 'user', createdAt: 2, content: 'Text' };
      const data = chatData({ serverBacked: true, chatMode: 'standard', messages: [
        { ...post, id: 'before', sequence: 1 },
        { ...notice, id: 'open', sequence: 2, chatModeChange: { chatMode: 'topic', actorName: ' Ada ', extra: true } },
        { ...post, id: 'during', sequence: 3 },
        { ...post, id: 'explicit', sequence: 4, entryMode: 'standard' },
        { ...notice, id: 'close', sequence: 5, chatModeChange: { chatMode: 'standard', actorName: ' ' } },
        { ...post, id: 'after', sequence: 6 },
      ] });
      const parsed = botGroupChatDataFromResource({ blocks: [{ id: 'chat', primitive, fallbackMarkdown: '', data }] })!;
      expect(parsed.messages[1].chatModeChange).toEqual({ chatMode: 'topic', actorName: 'Ada' });
      expect(parsed.messages[4].chatModeChange).toEqual({ chatMode: 'standard' });
      const modes = resolveBotGroupTimelineEntryModes(parsed.messages, { roomChatMode: parsed.chatMode });
      expect(['before', 'during', 'explicit', 'after'].map(id => modes.get(id))).toEqual(['standard', 'topic', 'standard', 'standard']);
    });

  it('only accepts mode changes from live top-level system notices and bounds the name', () => {
    const notice = { kind: 'notice', authorKind: 'system', content: 'Fallback', createdAt: 1, chatModeChange: { chatMode: 'topic' } };
    const messages = [
      { kind: 'message' }, { authorKind: 'user' }, { authorKind: 'bot' }, { deleted: true }, { threadRootId: 'root' },
      { chatModeChange: [] }, { chatModeChange: { chatMode: 'other' } }, { chatModeChange: null },
      { chatModeChange: { chatMode: 'topic', actorName: 'a'.repeat(513) } },
    ].map((part, i) => ({ ...notice, ...part, id: String(i), sequence: i + 1 }));
    const parsed = parseBotGroupChatData(chatData({ messages }))!;
    expect(parsed.messages).toHaveLength(messages.length);
    expect(parsed.messages.slice(0, -1).every(message => !message.chatModeChange)).toBe(true);
    expect(parsed.messages.at(-1)?.chatModeChange).toEqual({ chatMode: 'topic' });
  });

  it('keeps the live task card a computer sends on a teammate message, and only there', () => {
    const liveTask = { taskId: 'task-1', deviceId: null, title: 'Fix login', state: 'running', requesterName: 'Lin', botName: 'Abu' };
    const parsed = parseBotGroupChatData(chatData({ messages: [
      { id: 'card', sequence: 1, kind: 'message', authorKind: 'bot', authorName: 'Abu', content: '', createdAt: 1, liveTask },
      { id: 'person', sequence: 2, kind: 'message', authorKind: 'user', authorName: 'Lin', content: 'x', createdAt: 2, liveTask },
    ] }))!;
    expect(parsed.messages[0].liveTask).toMatchObject({ title: 'Fix login', state: 'running', requesterName: 'Lin' });
    expect(parsed.messages[1].liveTask).toBeUndefined();
  });

  it('preserves bounded executor-local runtimeFailureDiagnostic on failure notices and drops malformed ones', () => {
    const valid = parseBotGroupChatData(chatData({ messages: [{
      id: 'failure', sequence: 1, kind: 'notice', authorKind: 'system', authorName: 'Cindy', content: '', createdAt: 1,
      runtimeFailureCode: 'RUNTIME_ERROR',
      runtimeFailureDiagnostic: {
        stage: 'runtime',
        errorCode: 'context_length_exceeded',
        httpStatus: 400,
        summary: 'maximum context length exceeded',
        sessionId: 'session-1',
        recordedAt: 123,
      },
    }] }))!;
    expect(valid.messages[0].runtimeFailureDiagnostic).toEqual({
      stage: 'runtime',
      errorCode: 'context_length_exceeded',
      httpStatus: 400,
      summary: 'maximum context length exceeded',
      sessionId: 'session-1',
      recordedAt: 123,
    });
    const invalid = parseBotGroupChatData(chatData({ messages: [{
      id: 'failure-bad', sequence: 2, kind: 'notice', authorKind: 'system', authorName: 'Cindy', content: '', createdAt: 2,
      runtimeFailureCode: 'RUNTIME_ERROR',
      runtimeFailureDiagnostic: { stage: 'bogus', summary: 'x', recordedAt: 1 },
    }] }))!;
    expect(invalid.messages[0].runtimeFailureDiagnostic).toBeUndefined();
  });
  it.each([true, undefined, 'true'])('preserves own-companion removal capability only for explicit true (%s)', flag => {
    const parsed = parseBotGroupChatData(chatData({ supportsOwnBotRemoval: flag }));
    expect(parsed?.supportsOwnBotRemoval).toBe(flag === true);
  });

  it('preserves skip permissions, pending-skip support, execution identity and skipped rows from the computer', () => {
    const base = chatData().plans[0];
    const parsed = parseBotGroupChatData(chatData({ plans: [{ ...base, kind: 'talk', canManage: true, supportsPendingSkip: true, canSetAutoContinue: true,
      steps: [
        { ...base.steps[0], status: 'running', executionId: 'turn', executionStatus: 'queued' },
        { ...base.steps[1], status: 'skipped' },
      ],
    }] }))!;
    expect(parsed.plans[0]).toMatchObject({ canManage: true, supportsPendingSkip: true, canSetAutoContinue: true, steps: [
      { executionId: 'turn', executionStatus: 'queued' }, { status: 'skipped' },
    ] });
    const legacy = parseBotGroupChatData(chatData({ plans: [{ ...base, canManage: 'true', supportsPendingSkip: 'true', canSetAutoContinue: 'true' }] }))!;
    expect(legacy.plans[0].canManage).toBeUndefined();
    expect(legacy.plans[0].supportsPendingSkip).toBe(false);
    expect(legacy.plans[0].canSetAutoContinue).toBe(false);
    const reported = parseBotGroupChatData(chatData({ plans: [{ ...base, kind: 'talk', steps: [
      { ...base.steps[0], status: 'done', resultMessageId: null },
      { ...base.steps[1], status: 'done' },
    ] }] }))!;
    expect(reported.plans[0]!.steps.map(step => step.resultMessageId)).toEqual([null, undefined]);
    expect(botGroupPlanStepState(reported.plans[0]!, reported.plans[0]!.steps[0]!)).toBe('skipped');
    expect(botGroupPlanStepState(reported.plans[0]!, reported.plans[0]!.steps[1]!)).toBe('done');
  });
  it.each([
    ['all', 'talk', true, { kind: 'running', botName: '咪咪', talk: true }],
    ['mentioned', 'talk', true, null],
    ['all', 'talk', false, null],
    ['mentioned', 'future', 'true', { kind: 'running', botName: '' }],
  ] as const)('keeps the host queue reply policy through parsing (%s, %s, %s)', (replyMode, kind, canAdd, expected) => {
    const data = chatData({ replyMode, plans: [{ ...chatData().plans[0], status: 'running', kind, canAdd }] });
    const parsed = parseBotGroupChatData(data)!;
    expect(botGroupComposerPlanState(openBotGroupPlan(parsed), parsed.replyMode)).toEqual(expected);
    expect(parsed.plans[0].kind).toBe(kind === 'talk' ? 'talk' : undefined);
    expect(parsed.plans[0].canAdd).toBe(typeof canAdd === 'boolean' ? canAdd : undefined);
  });

  it.each([null, 7, 'http://example.invalid/avatar.png', 'file:///avatar.png',
    'https://user:pass@example.invalid/avatar.png', 'https://', `https://example.invalid/${'x'.repeat(4_096)}`,
  ])('drops an invalid member image URL without dropping its fallback: %s', avatarUrl => {
    const member = parseBotGroupChatData(chatData({ members: [
      { botId: 'person', name: 'Person', avatar: '🙂', avatarUrl, status: 'active' },
    ] }))!.members[0];
    expect(member.avatarUrl).toBeUndefined();
    expect(member.avatar).toBe('🙂');
  });

  it('retains validated management roles, revisions and capability without granting them to old hosts', () => {
    const parsed = parseBotGroupChatData(chatData({ revision: 3, supportsSettingsManagement: true,
      members: [{ botId: 'mimi', name: 'Mimi', role: 'admin', isOwned: true }] }));
    expect(parsed).toMatchObject({ revision: 3, supportsSettingsManagement: true, members: [{ role: 'admin', isOwned: true }] });
    expect(parseBotGroupChatData(chatData({ revision: -1 }))?.revision).toBeUndefined();
    expect(parseBotGroupChatData(chatData())?.supportsSettingsManagement).toBe(false);
  });
  it('keeps computer topic lock management only when the computer declares it', () => {
    const lockable = { id: 'root', sequence: 1, kind: 'message', authorKind: 'user', authorName: 'Leo', content: '话题', createdAt: 1, canLock: true, locked: true };
    const declared = parseBotGroupChatData(chatData({ serverBacked: true, supportsTopicLock: true, supportsTopicLockManagement: true, messages: [lockable] }))!;
    expect(declared).toMatchObject({ supportsTopicLock: true, supportsTopicLockManagement: true, messages: [{ canLock: true, locked: true }] });
    const legacy = parseBotGroupChatData(chatData({ serverBacked: true, supportsTopicLock: true, messages: [lockable] }))!;
    expect(legacy.supportsTopicLock).toBe(true);
    expect(legacy.messages[0].canLock).toBe(true);
    expect(legacy.supportsTopicLockManagement).toBeUndefined();
    expect(parseBotGroupChatData(chatData({ supportsTopicLockManagement: 'true' }))?.supportsTopicLockManagement).toBeUndefined();

    const renamable = { id: 'root', sequence: 1, kind: 'message', authorKind: 'user', authorName: 'Leo', content: '话题', createdAt: 1, canRenameTopic: true };
    const renameDeclared = parseBotGroupChatData(chatData({ serverBacked: true, supportsTopicRename: true, supportsTopicRenameManagement: true, messages: [renamable] }))!;
    expect(renameDeclared).toMatchObject({ supportsTopicRename: true, supportsTopicRenameManagement: true, messages: [{ canRenameTopic: true }] });
    const renameLegacy = parseBotGroupChatData(chatData({ serverBacked: true, supportsTopicRename: true, messages: [renamable] }))!;
    expect(renameLegacy.supportsTopicRename).toBe(true);
    expect(renameLegacy.supportsTopicRenameManagement).toBeUndefined();
  });
  it.each(['AUTH_REQUIRED', 'private diagnostic', undefined])('preserves only allowlisted runtime failure codes from the computer: %s', runtimeFailureCode => {
    const data = chatData({ messages: [{ id: 'failure', sequence: 1, kind: 'notice', authorKind: 'system',
      authorName: 'Bot', content: '', createdAt: 1, noticeCode: 'member-failed', runtimeFailureCode }] });
    const parsed = parseBotGroupChatData(data)!;
    expect(parsed.messages[0].runtimeFailureCode).toBe(runtimeFailureCode === 'AUTH_REQUIRED' ? runtimeFailureCode : undefined);
    expect(JSON.stringify(parsed.messages)).not.toContain('private diagnostic');
  });
  it.each([
    ['GROUP_AUTHORIZATION_REQUIRED', 'bot', false, true],
    ['GROUP_AUTHORIZATION_UNAVAILABLE', 'bot', false, true],
    ['ATTACHMENTS_UNAVAILABLE', 'bot', false, true],
    ['private diagnostic', 'bot', false, false],
    [undefined, 'bot', false, false],
    ['ATTACHMENTS_UNAVAILABLE', 'user', false, false],
    ['ATTACHMENTS_UNAVAILABLE', 'bot', true, false],
  ])('preserves only a live companion capability notice (%s, %s, deleted=%s)', (code, authorKind, deleted, keep) => {
    const parsed = parseBotGroupChatData(chatData({ messages: [{ id: 'capability', sequence: 1,
      kind: 'notice', authorKind, authorName: 'Bot', content: 'Readable host-language fallback',
      createdAt: 1, deleted, capabilityNoticeCode: code }] }))!;
    expect(parsed.messages[0].capabilityNoticeCode).toBe(keep ? code : undefined);
    expect(parsed.messages[0].content).toBe('Readable host-language fallback');
  });
  it('preserves server member identities and removal capability', () => {
    const parsed = parseBotGroupChatData(chatData({ serverBacked: true, supportsMemberRemoval: true,
      members: [{ botId: 'human', actorId: 'actor', actorKind: 'human', isOwned: false, name: 'Person', status: 'active' }] }));
    expect(parsed).toMatchObject({ serverBacked: true, supportsMemberRemoval: true,
      members: [expect.objectContaining({ actorId: 'actor', actorKind: 'human', isOwned: false })] });
    expect(parseBotGroupChatData(chatData())!.members[0]!.actorKind).toBe('bot');
    expect(parseBotGroupChatData(chatData({ serverBacked: true }))!.members[0]!.actorKind).toBeUndefined();
  });

  it('preserves validated companion guest access and ignores omitted, malformed or non-bot values', () => {
    const members = [
      { botId: 'own-none', actorId: 'own-none', actorKind: 'bot', isOwned: true, name: 'Luna', guestAccess: 'none' },
      { botId: 'own-chat', actorId: 'own-chat', actorKind: 'bot', isOwned: true, name: 'Orbit', guestAccess: 'chat' },
      { botId: 'other-tools', actorId: 'other-tools', actorKind: 'bot', isOwned: false, ownerName: 'Lin', name: 'Pebble', guestAccess: 'tools' },
      { botId: 'missing', actorId: 'missing', actorKind: 'bot', name: 'Legacy' },
      { botId: 'future', actorId: 'future', actorKind: 'bot', name: 'Future', guestAccess: 'admin' },
      { botId: 'upper', actorId: 'upper', actorKind: 'bot', name: 'Upper', guestAccess: 'TOOLS' },
      { botId: 'bool', actorId: 'bool', actorKind: 'bot', name: 'Bool', guestAccess: true },
      { botId: 'num', actorId: 'num', actorKind: 'bot', name: 'Num', guestAccess: 1 },
      { botId: 'null', actorId: 'null', actorKind: 'bot', name: 'Null', guestAccess: null },
      { botId: 'human', actorId: 'human', actorKind: 'human', isOwned: false, name: 'Human', guestAccess: 'tools' },
    ];
    const parsed = parseBotGroupChatData(chatData({ serverBacked: true, members }))!;
    expect(parsed.members.map(member => member.botId)).toEqual(members.map(member => member.botId));
    expect(parsed.members.slice(0, 3).map(member => member.guestAccess)).toEqual(['none', 'chat', 'tools']);
    expect(parsed.members.slice(3).every(member => !('guestAccess' in member))).toBe(true);
    const legacy = parseBotGroupChatData(chatData())!;
    expect(legacy.members.every(member => !('guestAccess' in member))).toBe(true);
  });

  it('keeps a validated 引用回复 and the tombstone it degrades to', () => {
    const quote = { messageId: '11111111-1111-4111-8111-111111111111', authorName: '咪咪', authorKind: 'bot',
      excerpt: '好的，我看看', attachmentCount: 0, attachmentName: null, sequence: 2 };
    const reply = (id: string, value: unknown) => ({ id, sequence: 5, kind: 'message', authorKind: 'user', authorBotId: null,
      authorName: '', content: '就这样', noticeCode: null, planId: null, files: [], createdAt: 50, quote: value });
    const parsed = parseBotGroupChatData(chatData({ messages: [
      { id: 'gone', sequence: 3, kind: 'message', authorKind: 'bot', authorBotId: 'mimi', authorName: '咪咪', content: '（消息已删除）', deleted: true, createdAt: 30 },
      reply('q1', quote),
      reply('q2', { ...quote, messageId: '../other-group' }),
      reply('q3', { ...quote, authorKind: 'system' }),
      reply('q4', { ...quote, originalDeleted: true }),
    ] }))!;
    const byId = new Map(parsed.messages.map(message => [message.id, message]));
    expect(byId.get('gone')?.deleted).toBe(true);
    expect(byId.get('q1')?.quote).toEqual(quote);
    expect(byId.get('q2')?.quote).toBeUndefined();
    expect(byId.get('q3')?.quote).toBeUndefined();
    expect(byId.get('q4')?.quote).toEqual({ ...quote, originalDeleted: true });
    expect(parseBotGroupChatData(chatData())!.messages.every(message => !message.quote && !message.deleted)).toBe(true);
  });

  it('preserves an owned-host process reference through remote group and thread data', () => {
    const process = { groupId: 'g1', executionId: 'turn', sessionId: 'lane', clientId: 'source' };
    const base = { id: 'p', sequence: 7, kind: 'message', authorKind: 'bot', authorBotId: 'mimi', authorName: '',
      content: 'Result', noticeCode: null, planId: null, files: [], createdAt: 70, process, threadRootId: 'root' };
    const view = parseBotGroupChatData(chatData({ messages: [base, { ...base, id: 'human', authorKind: 'user' },
      { ...base, id: 'bad', process: { ...process, sessionId: '' } }, { ...base, id: 'deleted', deleted: true }] }))!;
    expect(view.messages[0]).toMatchObject({ process, threadRootId: 'root', content: 'Result' });
    expect(view.messages.slice(1).every(row => !row.process)).toBe(true);
  });

  it('keeps a validated task card only on a teammate message (bot-group-chat.md §10)', () => {
    const meta = { v: 1, role: 'delegation-request', delegationId: 'task-1', fromBotId: 'mimi', fromBotName: '咪咪', toBotId: null,
      toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-1', objective: '写官网首页' };
    const task = { meta, state: 'started', title: '官网首页' };
    const posted = (id: string, authorKind: 'bot' | 'user', value: unknown) => ({ id, sequence: 7, kind: 'message', authorKind,
      authorBotId: authorKind === 'bot' ? 'mimi' : null, authorName: '', content: '', noticeCode: null, planId: null, files: [], createdAt: 70, task: value });
    const parsed = parseBotGroupChatData(chatData({ messages: [
      posted('t1', 'bot', task),
      posted('t2', 'bot', { ...task, state: 'paused' }),
      posted('t3', 'bot', { ...task, meta: { ...meta, role: 'delegation-result' } }),
      posted('t4', 'user', task),
    ] }))!;
    const byId = new Map(parsed.messages.map(message => [message.id, message]));
    expect(byId.get('t1')?.task).toEqual(task);
    expect(byId.get('t2')?.task).toBeUndefined();
    expect(byId.get('t3')?.task).toBeUndefined();
    expect(byId.get('t4')?.task).toBeUndefined();
  });

  it('preserves a server join notice through the phone projection', () => {
    const joined = { id: 'joined', sequence: 20, kind: 'notice', authorKind: 'system', authorBotId: null,
      authorName: 'Taylor', content: 'Taylor joined the group', noticeCode: 'member-joined',
      planId: null, createdAt: 20 };
    const parsed = parseBotGroupChatData(chatData({ messages: [joined],
      lastMessage: { authorKind: 'system', authorName: 'Taylor', preview: joined.content, noticeCode: joined.noticeCode, createdAt: 20 } }))!;
    expect(parsed.messages[0]).toMatchObject(joined);
    expect(parsed.lastMessage).toMatchObject({ authorKind: 'system', noticeCode: 'member-joined', authorName: 'Taylor' });
  });

  it('validates the host projection field by field and keeps host paths off the phone', () => {
    const parsed = parseBotGroupChatData(chatData())!;
    expect(parsed.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm4']);
    expect(parsed.messages[0]!.mentions).toEqual({ all: true, botIds: ['mimi'] });
    expect(parsed.messages[2]).toMatchObject({ kind: 'notice', noticeCode: null, content: 'fallback', files: [] });
    expect(parsed.members[1]!.status).toBe('paused');
    expect(parsed.projectDir).toBeNull();
    expect(parsed.projectDirName).toBe('site');
    expect(parsed.plans.map((plan) => plan.id)).toEqual(['p1']);
    expect(parsed.plans[0]!.workDir).toBeNull();
    expect(parsed.round).toEqual({ status: 'running', speakers: [{ botId: 'abu', sessionId: 's1', activity: 'step' }], canContinue: false });
    expect(parsed.openPlan).toMatchObject({ id: 'p1', status: 'waiting', currentStepStatus: 'done' });
    expect(parsed.hasMoreBefore).toBe(true);
  });

  it.each([true, false, undefined, 'true'])('retains requester permission without granting it to old or malformed hosts (%s)', isSelfRequested => {
    const parsed = parseBotGroupChatData(chatData({ round: { status: 'running', speakers: [{
      botId: 'mimi', sessionId: null, activity: 'reply', executionId: 'work', timelineAt: 123, sourceMessageId: 'source', requesterName: 'Ann', isSelfRequested,
    }] } }))!;
    expect(parsed.round.speakers[0]).toMatchObject({ timelineAt: 123, sourceMessageId: 'source', requesterName: 'Ann' });
    expect(parsed.round.speakers[0]?.isSelfRequested === true).toBe(isSelfRequested === true);
  });

  it.each([true, false, undefined, 'true'])('ignores legacy stop-all and reads literal ownership support (%s)', supportsScopedStop => {
    const parsed = parseBotGroupChatData(chatData({ serverBacked: true, canStopAll: true, supportsScopedStop, supportsOwnedStop: supportsScopedStop,
      plans: [{ ...chatData().plans[0], canStop: true, steps: chatData().plans[0].steps.map(step => ({ ...step, canStop: true })) }],
      round: { status: 'running', speakers: [], othersActive: true, canStop: false },
    }))!;
    expect(parsed.canStopAll).toBe(false);
    expect(parsed.supportsOwnedStop).toBe(supportsScopedStop === true);
    expect(parsed.plans[0]?.canStop).toBe(supportsScopedStop === true);
    expect(parsed.plans[0]?.steps.every(step => step.canStop)).toBe(supportsScopedStop === true);
    expect(parsed.round.othersActive).toBe(true);
    expect(parsed.round.canStop).toBe(false);
    expect(parsed.supportsScopedStop).toBe(supportsScopedStop === true);
  });

  it('reads attachments and the attachment support flag, keeping only computer media addresses', () => {
    const data = chatData({ supportsAttachments: true });
    (data.messages[1] as Record<string, unknown>).attachments = [
      { id: 'x1', name: 'shot.png', category: 'image', mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/abc.png', path: '/Users/me/shot.png' },
      { id: 'x2', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf', size: 30, url: null, path: null, annotated: 'yes' },
      { id: 'x3', name: 'odd.bin', category: 'future', mimeType: 7, size: -1, url: 'https://elsewhere.example/x.png' },
      { id: 'x4', name: 'late.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' },
      { id: 'x5', name: 'gone.md', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' },
      { id: 'x6', name: 'odd-state.txt', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'future' },
      { id: '', name: 'no-id.png' },
      'garbage',
    ];
    const parsed = parseBotGroupChatData(data)!;
    expect(parsed.supportsAttachments).toBe(true);
    expect(parsed.messages[0]!.attachments).toEqual([
      { id: 'x1', name: 'shot.png', category: 'image', mimeType: 'image/png', size: 12, url: 'cindy-media://blobs/abc.png', path: null },
      { id: 'x2', name: 'brief.pdf', category: 'pdf', mimeType: 'application/pdf', size: 30, url: null, path: null },
      { id: 'x3', name: 'odd.bin', category: 'file', mimeType: '', size: 0, url: null, path: null },
      { id: 'x4', name: 'late.png', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'loading' },
      { id: 'x5', name: 'gone.md', category: 'file', mimeType: '', size: 0, url: null, path: null, state: 'unavailable' },
      { id: 'x6', name: 'odd-state.txt', category: 'file', mimeType: '', size: 0, url: null, path: null },
    ]);
    const old = parseBotGroupChatData(chatData())!;
    expect(old.supportsAttachments).toBe(false);
    expect(old.messages.every((message) => message.attachments.length === 0)).toBe(true);
  });

  it('rejects data without the essentials', () => {
    expect(parseBotGroupChatData(null)).toBeNull();
    expect(parseBotGroupChatData(chatData({ id: '' }))).toBeNull();
    expect(parseBotGroupChatData(chatData({ members: 'x' }))).toBeNull();
    expect(parseBotGroupChatData(chatData({ messages: undefined }))).toBeNull();
  });

  it('reads only the declared chat block of a resource', () => {
    expect(botGroupChatDataFromResource({ blocks: [{ id: 'chat', primitive: 'markdown', fallbackMarkdown: 'x' }] })).toBeNull();
    expect(botGroupChatDataFromResource({ blocks: [{ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '', data: chatData() }] })?.id).toBe('g1');
  });
});

describe('group rows', () => {
  const row = (deviceId: string, id: string, timestamp: number, title = id): HostedRemoteCollectionItem => ({
    key: `${deviceId}:${id}`, host: { deviceId, deviceName: deviceId },
    item: {
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id }, revision: '1',
      display: { title, subtitle: '咪咪、阿布', timestamp },
      links: [
        { rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'mimi' } }, label: '咪咪' },
        { rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'mimi' } }, label: '咪咪' },
        { rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'abu' } }, label: { fallback: 'Abu', translations: { 'zh-CN': '阿布' } } },
        { rel: 'conversation', target: { kind: 'session', sessionId: 's' } },
      ],
    },
  });

  it('lists members in order from the member links, once each', () => {
    expect(botGroupMemberLinks(row('mac', 'g1', 1).item, 'zh-CN')).toEqual([
      { botId: 'mimi', label: '咪咪' },
      { botId: 'abu', label: '阿布' },
    ]);
  });

  it('orders by latest activity and filters by group or member name', () => {
    const rows = [row('mac', 'old', 1, '周末'), row('mac', 'new', 5, '官网'), row('pc', 'new', 3, '官网')];
    expect(orderedBotGroups(rows, '', 'zh-CN').map((entry) => entry.key)).toEqual(['mac:new', 'pc:new', 'mac:old']);
    expect(orderedBotGroups(rows, '周末', 'zh-CN').map((entry) => entry.key)).toEqual(['mac:old']);
    expect(orderedBotGroups(rows, '阿布', 'zh-CN')).toHaveLength(3);
    expect(orderedBotGroups(rows, 'nobody', 'zh-CN')).toEqual([]);
  });

  it('detects hosts that advertise group chats', () => {
    expect(hasBotGroupCollection({ collections: [{ id: 'bot-groups', resourceKind: 'bot-group' }] })).toBe(true);
    expect(hasBotGroupCollection({ collections: [{ id: 'teammates', resourceKind: 'bot' }] })).toBe(false);
    expect(hasBotGroupCollection(null)).toBe(false);
  });
});

describe('actions', () => {
  it('preserves leave and owner authority through the remote projection without granting management to ordinary members', () => {
    const members = [
      { botId: 'me', actorId: 'me', name: 'Me', isSelf: true, isOwned: true, role: 'member' },
      { botId: 'bot', actorId: 'bot', name: 'Bot', isOwned: true, role: 'owner' },
    ];
    const ownGroup = parseBotGroupChatData(chatData({ serverBacked: true, supportsSettingsManagement: true, revision: 1, members }))!;
    expect(chatGroupMembership(ownGroup)).toMatchObject({ owner: true, manager: true, canLeave: false });
    expect(canManageBotGroup(ownGroup)).toBe(true);
    const memberGroup = parseBotGroupChatData(chatData({ serverBacked: true, supportsSettingsManagement: true, revision: 1,
      members: [members[0], { ...members[1], isOwned: false }] }))!;
    expect(chatGroupMembership(memberGroup)).toMatchObject({ owner: false, manager: false, canLeave: true });
    expect(canManageBotGroup(memberGroup)).toBe(false);
  });

  it.each([
    [Object.assign(new Error('PLAN_OPEN'), { code: 'INVALID_PARAMS' }), 'PLAN_OPEN'],
    ['[INVALID_PARAMS] MEMBER_LIMIT', 'MEMBER_LIMIT'],
    [new Error('[NOT_FOUND] NOT_FOUND'), 'NOT_FOUND'],
    [new Error('[INVALID_PARAMS] MEMBER_UNAVAILABLE'), 'MEMBER_UNAVAILABLE'],
    [new Error('[INVALID_PARAMS] MENTION_UNAVAILABLE'), 'MENTION_UNAVAILABLE'],
    [new Error('[NOT_CONNECTED] not online within 1500ms'), null],
    [new Error('XPLAN_OPEN'), null],
  ])('reads the group error code of %s', (error, code) => {
    expect(botGroupErrorCode(error)).toBe(code);
  });

  it('finds the new group in the create receipt', () => {
    expect(createdBotGroupId([
      { kind: 'refresh-collection', collectionId: 'bot-groups' },
      { kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'g9' } } },
    ])).toBe('g9');
    expect(createdBotGroupId([{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'x' } } }])).toBeNull();
    expect(createdBotGroupId(undefined)).toBeNull();
  });

  it('projects a member avatar like the teammates collection', () => {
    expect(botGroupMemberAvatar({ name: '咪咪', avatar: '🐱', avatarColor: 'red' })).toEqual({ kind: 'emoji', value: '🐱', fallbackText: '咪', color: 'red' });
    expect(botGroupMemberAvatar({ name: 'A', avatar: 'cindy://avatar/preset/cindy', avatarColor: '' }).kind).toBe('asset');
    expect(botGroupMemberAvatar({ name: 'A', avatar: 'cindy-media://avatar/x.png', avatarColor: '' }).kind).toBe('media');
    expect(botGroupMemberAvatar({ name: 'A', avatar: '', avatarColor: '' }).kind).toBe('text');
  });

  it('reuses the clientId only for the same text and the same 分工 tag', () => {
    let serial = 0;
    const next = () => `c${++serial}`;
    const first = nextBotGroupSendAttempt(null, 'hi', false, next);
    expect(nextBotGroupSendAttempt(first, 'hi', false, next)).toBe(first);
    expect(nextBotGroupSendAttempt(first, 'hi', true, next).clientId).toBe('c2');
    expect(nextBotGroupSendAttempt(first, 'hello', false, next).clientId).toBe('c3');
  });

  it('allocates a fresh clientId when only the effective topic title changes', () => {
    let serial = 0;
    const next = () => `c${++serial}`;
    const attempt = (previous: ReturnType<typeof nextBotGroupSendAttempt> | null, title?: string) =>
      nextBotGroupSendAttempt(previous, 'fixed body', false, next, [], undefined, undefined, title);
    const first = attempt(null, 'Old title');
    expect(attempt(first, 'Old title')).toBe(first);
    expect(attempt(first, 'New title').clientId).toBe('c2');
    const untitled = attempt(first);
    expect(untitled.clientId).toBe('c3');
    expect(attempt(untitled)).toBe(untitled);
    expect(attempt(untitled, 'New title').clientId).toBe('c4');
  });

  it('treats different attachments as a different message', () => {
    let serial = 0;
    const next = () => `c${++serial}`;
    const first = nextBotGroupSendAttempt(null, '', false, next, ['a1', 'a2']);
    expect(nextBotGroupSendAttempt(first, '', false, next, ['a1', 'a2'])).toBe(first);
    expect(nextBotGroupSendAttempt(first, '', false, next, ['a1']).clientId).toBe('c2');
    expect(nextBotGroupSendAttempt(first, '', false, next, ['a2', 'a1']).clientId).toBe('c3');
    expect(nextBotGroupSendAttempt(first, '', false, next).clientId).toBe('c4');
  });

  it('reuses an unchanged target intent but gives changed IDs, order or Everyone a new key', () => {
    let serial = 0;
    const next = () => `c${++serial}`;
    const first = nextBotGroupSendAttempt(null, '@Ann', false, next, [], { all: false, botIds: ['picked', 'other'] });
    expect(nextBotGroupSendAttempt(first, '@Ann', false, next, [], { botIds: ['picked', 'other'], all: false })).toBe(first);
    expect(nextBotGroupSendAttempt(first, '@Ann', false, next, [], { all: false, botIds: ['new'] }).clientId).toBe('c2');
    expect(nextBotGroupSendAttempt(first, '@Ann', false, next, [], { all: false, botIds: ['other', 'picked'] }).clientId).toBe('c3');
    expect(nextBotGroupSendAttempt(first, '@Ann', false, next, [], { all: true, botIds: ['picked', 'other'] }).clientId).toBe('c4');
    const quoted = nextBotGroupSendAttempt(first, '@Ann', false, next, [], { all: false, botIds: ['picked', 'other'] }, 'original');
    expect(quoted.clientId).toBe('c5');
    expect(nextBotGroupSendAttempt(quoted, '@Ann', false, next, [], { all: false, botIds: ['picked', 'other'] }, 'original')).toBe(quoted);
    expect(nextBotGroupSendAttempt(quoted, '@Ann', false, next, [], { all: false, botIds: ['picked', 'other'] }, 'another').clientId).toBe('c6');
  });
});

it('retains notification capability and confirmed mode from a computer', () => {
  expect(parseBotGroupChatData(chatData({ supportsNotificationSettings: true, notificationMode: 'mentions' })))
    .toMatchObject({ supportsNotificationSettings: true, notificationMode: 'mentions' });
  expect(parseBotGroupChatData(chatData({ notificationMode: 'mentions', notificationModeInherited: true })))
    .toMatchObject({ notificationMode: 'mentions', notificationModeInherited: true });
  expect(parseBotGroupChatData(chatData({ notificationMode: 'unknown', notificationModeInherited: true })))
    .not.toHaveProperty('notificationModeInherited');
  expect(parseBotGroupChatData(chatData({ notificationMode: 'unknown' }))?.notificationMode).toBeUndefined();
});

it('retains the invitation setting from a computer without enabling it on old hosts', () => {
  expect(parseBotGroupChatData(chatData({ supportsMemberInvites: true, allowMemberInvites: true })))
    .toMatchObject({ supportsMemberInvites: true, allowMemberInvites: true });
  expect(parseBotGroupChatData(chatData()))
    .toMatchObject({ supportsMemberInvites: false, allowMemberInvites: false });
});

it('retains the @everyone member permission from a computer and defaults to false when omitted', () => {
  expect(parseBotGroupChatData(chatData({ supportsMemberMentionAll: true, allowMemberMentionAll: true })))
    .toMatchObject({ supportsMemberMentionAll: true, allowMemberMentionAll: true });
  expect(parseBotGroupChatData(chatData()))
    .toMatchObject({ supportsMemberMentionAll: false, allowMemberMentionAll: false });
});

it('retains a remote execution timeline anchor independently of elapsed start', () => {
  for (const startedAt of [undefined, 60_000]) {
    const parsed = parseBotGroupChatData(chatData({ round: { status: 'running', canContinue: false,
      speakers: [{ botId: 'abu', sessionId: null, executionId: 'run', activity: 'reply', timelineAt: 40_000, startedAt }] } }))!;
    expect(parsed.round.speakers[0]).toMatchObject({ timelineAt: 40_000 });
    expect(parsed.round.speakers[0]?.startedAt).toBe(startedAt);
  }
});

it('opens the execution acceptance scene through the actual remote resource reader', async () => {
  const ref = { collectionId: 'bot-groups', kind: 'bot-group', id: 'execution-qa' };
  const resource = await getRemoteResource(async <T,>(_device: string, channel: string, args?: unknown[]) =>
    groupExecutionVisualFixture(channel, args ?? []) as T, { deviceId: 'mock', deviceName: 'Mock' }, ref, 'zh-CN', ['bot-group-chat']);
  expect(botGroupChatDataFromResource(resource)?.round.speakers).toHaveLength(4);
});

it('preserves topic ownership and unresolved sources across the computer bridge', () => {
  const round = { status: 'running', canContinue: false, speakers: [
    { botId: 'abu', sessionId: 's1', activity: 'reply', sourceMessageId: 'reply', threadRootId: 'topic' },
    { botId: 'abu', sessionId: 's2', activity: 'reply', sourceMessageId: 'main', threadRootId: null },
    { botId: 'abu', sessionId: 's3', activity: 'reply', sourceMessageId: 'unknown' },
  ] };
  expect(parseBotGroupChatData({ ...chatData(), round })?.round.speakers).toEqual(round.speakers);
});

it('retains enterprise org identity and external flags through remote parsing without inventing them', () => {
  const parsed = parseBotGroupChatData(chatData({
    orgName: '星辰科技',
    external: true,
    members: [
      { botId: 'h1', actorId: 'h1', actorKind: 'human', name: '林知行', orgName: '星辰科技', department: '客户端组', departmentPath: '研发中心 / 客户端组', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'h2', actorId: 'h2', actorKind: 'human', name: 'Alex Chen', orgName: 'BetaCorp', external: true, showOrgName: true, avatar: '', avatarColor: '', status: 'active' },
    ],
  }))!;
  expect(parsed).toMatchObject({ orgName: '星辰科技', external: true });
  expect(parsed.members[0]).toMatchObject({ orgName: '星辰科技', department: '客户端组', departmentPath: '研发中心 / 客户端组' });
  expect(parsed.members[0]?.external).toBeUndefined();
  expect(parsed.members[1]).toMatchObject({ orgName: 'BetaCorp', external: true, showOrgName: true });
  expect(parsed.members[1]?.department).toBeUndefined();
  const legacy = parseBotGroupChatData(chatData())!;
  expect(legacy.external).toBeUndefined();
  expect(legacy.orgName).toBeUndefined();
});

it('looks up only the members a group avatar can show', () => {
  const ids = Array.from({ length: 200 }, (_, index) => `bot-${index}`);
  const link = (id: string) => ({ rel: 'member', target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id } }, label: `Name ${id}` });
  const row = { item: { links: [ids[0], ...ids].map(link) }, groupMembers: ids.map(botId => ({ botId, name: `Saved ${botId}` })) };
  const identityFor = vi.fn((botId: string, name = '', member?: { name: string }) => ({ botId, name: `${name} / ${member?.name}` }));
  expect(botGroupAvatarMembers(row as never, 'en', identityFor)).toEqual(ids.slice(0, 5).map(botId => ({ botId, name: `Name ${botId} / Saved ${botId}` })));
  expect(identityFor).toHaveBeenCalledTimes(5);
});
