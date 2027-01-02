import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAcknowledgedBotReadState } from '../botReadStateStore.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ ownerDir: '', sqlite: null as import('better-sqlite3').Database | null, ownerCurrent: (): boolean => true }));

vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(), ownerScopedUserDataPath: () => h.ownerDir,
}));
vi.mock('../../localDb/client/current.js', async () => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  return { getDbClient: () => ({ drizzle: drizzle(h.sqlite!) }) };
});
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ owner: 'a' }),
  isDataOwnerBroadcastScopeCurrent: () => h.ownerCurrent(),
}));

import { remoteResourceRegistry } from '../../device-link/remoteResourceRegistry.js';
import { createBotGroupRemoteResourceProvider, createSingleFlightMap } from '../botGroupRemoteResourceCore.js';
import {
  botGroupMembersVisibleRemotely,
  botGroupRemoteChatData,
  botGroupRemoteItem,
  botGroupRemotePreview,
  registerBotGroupRemoteResourceProvider,
} from '../botGroupRemoteResourceProvider.js';
import type { BotGroupChatService } from '../botGroupChatService.js';
import {
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  type BotGroupAttachment,
  type BotGroupDetail,
  type BotGroupSummary,
  type BotGroupThreadShareView,
} from '../../../shared/botGroupChat.js';

const context = { controllerDeviceId: 'phone-1' };
const client = (primitives: string[] = []) => ({ protocolVersion: 1, primitives, locale: 'zh-CN' });
const ref = (id: string) => ({ collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id });

function summary(overrides: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id: 'g1',
    name: '官网介绍页',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [
      { botId: 'mimi', name: '咪咪', avatar: '🐱', avatarColor: 'red', status: 'active' },
      { botId: 'abu', name: '阿布', avatar: '🦉', avatarColor: 'blue', status: 'active' },
    ],
    organizerBotId: 'mimi',
    projectDir: '/Users/me/site',
    lastMessage: { authorKind: 'bot', authorName: '阿布', preview: '写好了', createdAt: 50 },
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    createdAt: 1,
    updatedAt: 40,
    ...overrides,
  };
}

function detail(overrides: Partial<BotGroupDetail> = {}): BotGroupDetail {
  return {
    ...summary(),
    messages: [
      {
        id: 'm1', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: null, authorName: '',
        content: '做个页面', mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 10,
      },
      {
        id: 'm2', sequence: 2, kind: 'message', authorKind: 'bot', authorBotId: 'abu', authorName: '阿布',
        content: '写好了', mentions: { all: false, botIds: [] }, noticeCode: null, planId: 'p1', files: ['index.html'], attachments: [], createdAt: 50,
      },
    ],
    hasMoreBefore: false,
    round: { status: 'idle', speakers: [], canContinue: false },
    plans: [{
      id: 'p1', status: 'done', organizerBotId: 'mimi', organizerName: '咪咪',
      steps: [{ position: 0, botId: 'abu', botName: '阿布', task: '写代码', status: 'done' }],
      currentStep: 0, workDir: '/Users/me/site/.cindy-worktrees/brave', branch: 'cindy/brave', createdAt: 1, updatedAt: 2,
    }],
    ...overrides,
  };
}

const service = {
  listGroups: vi.fn(),
  getGroup: vi.fn(),
  createGroup: vi.fn(),
  updateGroup: vi.fn(),
  setMembers: vi.fn(),
  deleteGroup: vi.fn(),
  sendMessage: vi.fn(),
  continueRound: vi.fn(),
  stopRound: vi.fn(),
  startPlan: vi.fn(),
  dismissPlan: vi.fn(),
  continuePlan: vi.fn(),
  retryPlan: vi.fn(),
  editPlanStep: vi.fn(),
  chatServer: { manage: vi.fn(), mask: vi.fn(), mentions: vi.fn(), ownedBots: vi.fn(), readers: vi.fn() },
};

describe('bot group remote resources', () => {
  beforeAll(() => {
    registerBotGroupRemoteResourceProvider(() => service as unknown as BotGroupChatService);
  });

  beforeEach(() => {
    h.sqlite = new Database(':memory:');
    h.sqlite.exec(`
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, hidden_at INTEGER, status TEXT NOT NULL);
      INSERT INTO bot_profiles VALUES ('mimi', NULL, 'active'), ('abu', NULL, 'active'), ('ghost', 5, 'active');
    `);
    h.ownerCurrent = () => true;
    for (const fn of Object.values(service)) if (typeof fn === 'function') fn.mockReset();
    service.chatServer.manage.mockReset().mockResolvedValue({ ok: true });
    service.chatServer.ownedBots.mockReset().mockResolvedValue({ ok: true, bots: [
      { actorId: 'actor-linux', botId: 'linux', name: 'Linux' },
      { actorId: 'actor-hidden', botId: 'ghost', name: 'Hidden' },
    ] });
    service.getGroup.mockResolvedValue({ ok: true, group: detail() });
    for (const name of ['updateGroup', 'setMembers', 'deleteGroup', 'continueRound', 'stopRound', 'startPlan', 'dismissPlan', 'continuePlan', 'retryPlan', 'editPlanStep'] as const) {
      service[name].mockResolvedValue({ ok: true });
    }
    service.sendMessage.mockResolvedValue({ ok: true, messageId: 'm3' });
  });

  afterEach(() => h.sqlite?.close());

  it('preserves ownership support and refuses legacy all before dispatch', async () => {
    expect(botGroupRemoteChatData(detail()).supportsScopedStop).toBe(false);
    const group = detail({ serverBacked: true, singleSpeaker: true, canStopAll: true, supportsOwnedStop: true });
    expect(botGroupRemoteChatData(group).supportsScopedStop).toBe(true);
    expect(botGroupRemoteChatData(group)).toMatchObject({ canStopAll: false, supportsOwnedStop: true });
    service.getGroup.mockResolvedValue({ ok: true, group });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'stop', resourceRef: ref('g1') });
    expect(service.stopRound).toHaveBeenCalledWith('g1', undefined);
    service.stopRound.mockClear();
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'stop', resourceRef: ref('g1'), input: { scope: 'all' } })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'ROLE_REQUIRED' });
    expect(service.stopRound).not.toHaveBeenCalled();
  });

  describe('topic lock through the phone', () => {
    const lockInvoke = (input: Record<string, unknown>, provider = remoteResourceRegistry) => provider.invoke(context, {
      client: client([BOT_GROUP_CHAT_PRIMITIVE]), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'lockTopic', resourceRef: ref('g1'), input });
    const topicGroup = (overrides: Partial<BotGroupDetail> = {}) => detail({ serverBacked: true, chatMode: 'topic', supportsTopicMode: true, supportsTopicLock: true,
      messages: [{ ...detail().messages[0]!, id: 'root', title: '待锁定的话题', canLock: true }], ...overrides });

    it('declares topic lock management only for server groups that support topic lock', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      const declared = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
      expect(declared.blocks?.[0]).toMatchObject({ data: { supportsTopicLock: true, supportsTopicLockManagement: true, messages: [{ id: 'root', canLock: true }] } });
      for (const group of [topicGroup({ supportsTopicLock: undefined }), topicGroup({ serverBacked: false })]) {
        service.getGroup.mockResolvedValue({ ok: true, group });
        const resource = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
        expect((resource.blocks?.[0]?.data as Record<string, unknown>).supportsTopicLockManagement).toBeUndefined();
      }
    });

    it('forwards the direct lockTopic action and returns a refresh receipt', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      await expect(lockInvoke({ messageId: 'root', locked: true })).resolves.toEqual({ effects: [{ kind: 'refresh-resource', ref: ref('g1') }] });
      expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'lockTopic', messageId: 'root', locked: true } });
    });

    it('passes the server refusal back to the phone', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      service.chatServer.manage.mockResolvedValueOnce({ ok: false, errorCode: 'TOPIC_LOCK_FORBIDDEN' });
      await expect(lockInvoke({ messageId: 'root', locked: true })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'TOPIC_LOCK_FORBIDDEN' });
    });

    it.each([
      ['a group without topic lock', () => topicGroup({ supportsTopicLock: undefined }), { messageId: 'root', locked: true }, 'UNSUPPORTED_OPERATION'],
      ['a local group', () => topicGroup({ serverBacked: false }), { messageId: 'root', locked: true }, 'UNSUPPORTED_OPERATION'],
      ['a missing message id', () => topicGroup(), { locked: true }, 'INVALID_PARAMS'],
      ['a non-boolean lock state', () => topicGroup(), { messageId: 'root', locked: 'true' }, 'INVALID_PARAMS'],
    ])('refuses %s before reaching the server', async (_case, group, input, message) => {
      service.getGroup.mockResolvedValue({ ok: true, group: group() });
      await expect(lockInvoke(input)).rejects.toMatchObject({ code: 'INVALID_PARAMS', message });
      expect(service.chatServer.manage).not.toHaveBeenCalled();
    });

    it('fails closed for a provider that does not declare topic lock management', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      const provider = createBotGroupRemoteResourceProvider(() => service as unknown as BotGroupChatService, {
        captureScope: () => () => true,
        remoteVisibility: async botIds => new Map(botIds.map(botId => [botId, true])),
      });
      const resource = await provider.get!(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
      const data = resource.blocks?.[0]?.data as Record<string, unknown>;
      expect(data).toMatchObject({ supportsTopicLock: true });
      expect(data.supportsTopicLockManagement).toBeUndefined();
      await expect(provider.invoke!(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        actionId: 'lockTopic', resourceRef: ref('g1'), input: { messageId: 'root', locked: true } })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'UNSUPPORTED_OPERATION' });
      expect(service.chatServer.manage).not.toHaveBeenCalled();
    });
  });

  describe('topic rename bridging', () => {
    const renameInvoke = (input: Record<string, unknown>) => remoteResourceRegistry.invoke(context, {
      client: client([BOT_GROUP_CHAT_PRIMITIVE]), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'renameTopic', resourceRef: ref('g1'), input });
    const topicGroup = (overrides: Partial<BotGroupDetail> = {}) => detail({ serverBacked: true, chatMode: 'topic', supportsTopicMode: true, supportsTopicRename: true,
      messages: [{ ...detail().messages[0]!, id: 'root', title: '草稿合同', canRenameTopic: true }], ...overrides });

    it('declares topic rename management only for server groups that support topic rename', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      const declared = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
      expect(declared.blocks?.[0]).toMatchObject({ data: { supportsTopicRename: true, supportsTopicRenameManagement: true, messages: [{ id: 'root', canRenameTopic: true }] } });
      for (const group of [topicGroup({ supportsTopicRename: undefined }), topicGroup({ serverBacked: false })]) {
        service.getGroup.mockResolvedValue({ ok: true, group });
        const resource = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
        expect((resource.blocks?.[0]?.data as Record<string, unknown>).supportsTopicRenameManagement).toBeUndefined();
      }
    });

    it('forwards the direct renameTopic action and refuses invalid inputs or missing declarations', async () => {
      service.getGroup.mockResolvedValue({ ok: true, group: topicGroup() });
      await expect(renameInvoke({ messageId: 'root', title: '正式合同 A' })).resolves.toEqual({ effects: [{ kind: 'refresh-resource', ref: ref('g1') }] });
      expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'renameTopic', messageId: 'root', title: '正式合同 A' } });

      service.chatServer.manage.mockResolvedValueOnce({ ok: false, errorCode: 'TOPIC_RENAME_FORBIDDEN' });
      await expect(renameInvoke({ messageId: 'root', title: '越权改名' })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'TOPIC_RENAME_FORBIDDEN' });

      await expect(renameInvoke({ messageId: 'root', title: 123 })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'INVALID_PARAMS' });

      const provider = createBotGroupRemoteResourceProvider(() => service as unknown as BotGroupChatService, {
        captureScope: () => () => true,
        remoteVisibility: async botIds => new Map(botIds.map(botId => [botId, true])),
      });
      await expect(provider.invoke!(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        actionId: 'renameTopic', resourceRef: ref('g1'), input: { messageId: 'root', title: '正式合同' } })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'UNSUPPORTED_OPERATION' });
    });
  });

  it('omits archived groups from phone lists while keeping authorized history readable', async () => {
    const archived = detail({ serverBacked: true, archived: true });
    service.listGroups.mockResolvedValue({ ok: true, groups: [archived, summary({ id: 'active' })] });
    const result = await remoteResourceRegistry.list(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID });
    expect(result.items.map(item => item.ref.id)).toEqual(['active']);
    service.getGroup.mockResolvedValue({ ok: true, group: archived });
    const history = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
    expect(history.blocks?.[0]).toMatchObject({ data: { archived: true, messages: archived.messages } });
    expect(service.deleteGroup).not.toHaveBeenCalled();
    expect(service.chatServer.manage).not.toHaveBeenCalled();
  });

  it('advertises revision-checked settings only for server groups', () => {
    expect(botGroupRemoteChatData(detail()).supportsSettingsManagement).toBe(false);
    expect(botGroupRemoteChatData(detail({ serverBacked: true, revision: 3 })).supportsSettingsManagement).toBe(true);
  });

  it('forwards a group assistant change only for a supported group and its manager', async () => {
    const group = detail({ serverBacked: true, supportsGroupAssistant: true, assistantEnabled: true, revision: 5 });
    const change = () => remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'set-assistant', resourceRef: ref('g1'), input: { assistant: false, expectedRevision: 5 } });
    service.getGroup.mockResolvedValue({ ok: true, group });
    await expect(change()).rejects.toMatchObject({ message: 'ROLE_REQUIRED' });
    group.members[0] = { ...group.members[0], role: 'admin', isOwned: true };
    group.supportsGroupAssistant = false;
    await expect(change()).rejects.toMatchObject({ message: 'UNSUPPORTED_OPERATION' });
    expect(service.chatServer.manage).not.toHaveBeenCalled();
    group.supportsGroupAssistant = true;
    expect(botGroupRemoteChatData(group)).toMatchObject({ assistantEnabled: true, supportsAssistantManagement: true });
    await expect(change()).resolves.toMatchObject({ effects: [{ kind: 'refresh-resource', ref: ref('g1') }] });
    expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'update', assistant: false,
      expectedRevision: 5, name: group.name, topic: '', description: '' } });
  });

  it('rejects a stale settings snapshot before calling the group service', async () => {
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, revision: 5 }) });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'update', resourceRef: ref('g1'), input: { name: 'Old draft', expectedRevision: 4 } })).rejects.toMatchObject({ message: 'PRECONDITION_FAILED' });
    expect(service.updateGroup).not.toHaveBeenCalled();
  });

  it('passes the edited revision to the server and adds just one visible companion', async () => {
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, revision: 5 }) });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'update', resourceRef: ref('g1'), input: { name: 'New', expectedRevision: 5, allowMentionAllBots: false, allowMemberMentionAll: false, allowMemberInvites: true } });
    expect(service.updateGroup).toHaveBeenCalledWith({ groupId: 'g1', name: 'New', expectedRevision: 5, allowMentionAllBots: false, allowMemberMentionAll: false, allowMemberInvites: true });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'add-member', resourceRef: ref('g1'), input: { botId: 'abu', expectedRevision: 5 } });
    expect(service.setMembers).toHaveBeenCalledWith({ groupId: 'g1', botIds: ['abu'], addOnly: true });
  });

  it('does not invite a hidden companion through the new additive action', async () => {
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, revision: 5 }) });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'add-member', resourceRef: ref('g1'), input: { botId: 'ghost', expectedRevision: 5 } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(service.setMembers).not.toHaveBeenCalled();
  });

  it('creates and adds an owned remote companion without a local profile', async () => {
    service.createGroup.mockResolvedValue({ ok: true, groupId: 'g9' });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'create', input: { name: 'Remote', botIds: ['mimi', 'linux'] } });
    expect(service.createGroup).toHaveBeenCalledWith({ name: 'Remote', botIds: ['mimi', 'linux'] });
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, revision: 5 }) });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'add-member', resourceRef: ref('g1'), input: { botId: 'linux', expectedRevision: 5 } });
    expect(service.setMembers).toHaveBeenCalledWith({ groupId: 'g1', botIds: ['linux'], addOnly: true });
  });

  it('rejects unknown remote IDs and fences an account switch during discovery', async () => {
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'create', input: { name: 'Unknown', botIds: ['unknown'] } })).rejects.toMatchObject({ message: 'MEMBER_UNAVAILABLE' });
    service.chatServer.ownedBots.mockImplementationOnce(async () => {
      h.ownerCurrent = () => false;
      return { ok: true, bots: [{ actorId: 'actor-linux', botId: 'linux', name: 'Linux' }] };
    });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'create', input: { name: 'Old owner', botIds: ['linux'] } })).rejects.toBeTruthy();
    expect(service.createGroup).not.toHaveBeenCalled();
  });

  it('archives with the edited revision and never turns a settings delete into leaving', async () => {
    const group = detail({ serverBacked: true, revision: 5 }); group.members[0] = { ...group.members[0], isOwned: true, role: 'owner' };
    service.getGroup.mockResolvedValue({ ok: true, group });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'delete', resourceRef: ref('g1'), input: { expectedRevision: 5 } });
    expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'archive', archived: true, expectedRevision: 5 } });
    expect(service.deleteGroup).not.toHaveBeenCalled();
    group.members[0].role = 'admin';
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'delete', resourceRef: ref('g1'), input: { expectedRevision: 5 } })).rejects.toMatchObject({ message: 'PERMISSION_DENIED' });
  });

  it('retains legacy delete delegation for a non-owner leaving a server group', async () => {
    const group = detail({ serverBacked: true, revision: 5 });
    group.members[0] = { ...group.members[0], isOwned: true, role: 'member' };
    service.getGroup.mockResolvedValue({ ok: true, group });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'delete', resourceRef: ref('g1'), input: {} });
    expect(service.deleteGroup).toHaveBeenCalledWith('g1');
    expect(service.chatServer.manage).not.toHaveBeenCalled();
  });

  it('includes server groups with people and companions on another computer', async () => {
    const group = summary({ serverBacked: true, members: [
      { botId: 'person', actorId: 'person', actorKind: 'human', isOwned: false, name: 'Guest', avatar: '', avatarColor: 'red', status: 'active' },
      { botId: 'remote-bot', actorId: 'remote-bot', actorKind: 'bot', isOwned: true, name: 'Remote', avatar: '', avatarColor: 'blue', status: 'active' },
    ] });
    service.listGroups.mockResolvedValue({ ok: true, groups: [group] });
    const listed = await remoteResourceRegistry.list(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID });
    expect(listed.items.map(item => item.ref.id)).toEqual(['g1']);
  });

  it('denies list, detail and actions for a server group containing a hidden paused local companion', async () => {
    h.sqlite!.prepare("UPDATE bot_profiles SET status='paused' WHERE id='ghost'").run();
    const group = detail({ serverBacked: true, members: [{ botId: 'ghost', actorId: 'cloud-ghost', actorKind: 'bot', isOwned: true,
      name: 'Hidden', avatar: '', avatarColor: '', status: 'paused' }] });
    service.listGroups.mockResolvedValue({ ok: true, groups: [group] });
    service.getGroup.mockResolvedValue({ ok: true, group });
    expect((await remoteResourceRegistry.list(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID })).items).toEqual([]);
    await expect(remoteResourceRegistry.get(context, { client: client(), ref: ref('g1') })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'stop', resourceRef: ref('g1') })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(service.stopRound).not.toHaveBeenCalled();
  });
  it('lists only groups whose members are all visible to phones, with member links', async () => {
    const hidden = summary({
      id: 'g2',
      members: [...summary().members, { botId: 'ghost', name: '隐藏', avatar: '', avatarColor: '', status: 'active' }],
    });
    service.listGroups.mockResolvedValue({ ok: true, groups: [summary(), hidden] });
    const listed = await remoteResourceRegistry.list(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID });
    expect(listed.items.map((item) => item.ref.id)).toEqual(['g1']);
    expect(listed.items[0]!.links.map((link) => link.target)).toEqual([
      { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'mimi' } },
      { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'abu' } },
    ]);
    expect(JSON.stringify(listed)).not.toContain('/Users/me/site');
  });

  it('sends the group picture to the phone and refreshes the row when it changes', () => {
    const picture = 'https://cdn.example.com/group.png';
    const pictured = botGroupRemoteItem(summary({ avatarUrl: picture }));
    expect(pictured.display.avatar).toEqual({ kind: 'image', value: picture, fallbackText: '官' });
    expect(botGroupRemoteItem(summary()).display.avatar).toBeUndefined();
    expect(botGroupRemoteItem(summary({ avatarUrl: 'http://cdn.example.com/group.png' })).display.avatar).toBeUndefined();
    expect(pictured.revision).not.toEqual(botGroupRemoteItem(summary()).revision);
  });

  it('previews paused plan states like the desktop sidebar and keeps the latest message while executing', () => {
    const running = summary({
      openPlan: { id: 'p1', status: 'running', currentStep: 1, stepCount: 3, currentBotName: '阿布', currentStepStatus: 'running' },
    });
    expect(botGroupRemotePreview(running)).toMatchObject({ translations: { 'zh-CN': '阿布：写好了' } });
    expect(botGroupRemoteItem(summary({ speakingBotIds: ['abu'] })).display.generation).toBeUndefined();
    expect(botGroupRemoteItem(summary({ speakingBotIds: ['abu'] })).display.teammateActivity?.phase).not.toBe('running');
    expect(botGroupRemotePreview(summary({ planningBotId: 'mimi' }))).toMatchObject({ translations: { 'zh-CN': '阿布：写好了' } });
    const waiting = summary({
      openPlan: { id: 'p1', status: 'waiting', currentStep: 0, stepCount: 3, currentBotName: '咪咪', currentStepStatus: 'failed' },
    });
    expect(botGroupRemoteItem(waiting).display.teammateActivity).toEqual({ phase: 'needs-interaction' });
    expect(botGroupRemoteItem({ ...waiting, teammateActivity: { phase: 'error' } }).revision).not.toEqual(botGroupRemoteItem(waiting).revision);
    expect(botGroupRemotePreview(waiting)).toMatchObject({ translations: { 'zh-CN': '咪咪没做完' } });
    expect(botGroupRemotePreview(summary())).toMatchObject({ translations: { 'zh-CN': '阿布：写好了' } });
  });

  it('omits remote running state for own and peer executions in a server group', () => {
    const members = [
      { botId: 'cindy', actorKind: 'bot' as const, assistant: true, isOwned: false, name: 'Cindy', avatar: '', avatarColor: 'violet', status: 'active' as const },
      { botId: 'mimi', actorKind: 'bot' as const, isOwned: true, name: '咪咪', avatar: '', avatarColor: 'blue', status: 'active' as const },
    ];
    const peerOnly = summary({
      serverBacked: true,
      members,
      speakingBotIds: ['cindy'],
      teammateActivity: { phase: 'idle' },
      openPlan: { id: 'p1', status: 'running', currentStep: 0, stepCount: 2, currentBotName: 'Cindy', currentStepStatus: 'running' },
      round: { status: 'running', canContinue: false, othersActive: true, speakers: [
        { botId: 'cindy', executionId: 'e1', isSelfRequested: false, executionStatus: 'running', sessionId: null, activity: 'step' },
      ] },
    });
    const peerItem = botGroupRemoteItem(peerOnly);
    expect(peerItem.display.generation).toBeUndefined();
    expect(peerItem.display.teammateActivity).toEqual({ phase: 'idle' });
    expect(peerItem.display.preview).toMatchObject({ translations: { 'zh-CN': '阿布：写好了' } });

    const ownActive = summary({
      serverBacked: true,
      members,
      speakingBotIds: ['cindy', 'mimi'],
      teammateActivity: { phase: 'running' },
      round: { status: 'running', canContinue: false, othersActive: true, speakers: [
        { botId: 'cindy', executionId: 'e1', isSelfRequested: false, executionStatus: 'running', sessionId: null, activity: 'reply' },
        { botId: 'mimi', executionId: 'e2', isSelfRequested: false, executionStatus: 'running', sessionId: 'lane-mimi', activity: 'reply' },
      ] },
    });
    const ownItem = botGroupRemoteItem(ownActive);
    expect(ownItem.display.generation).toBeUndefined();
    expect(ownItem.display.teammateActivity).toEqual({ phase: 'idle' });
    expect(ownItem.display.preview).toEqual(peerItem.display.preview);
  });

  it('omits join notices from the phone group list preview', () => {
    const preview = botGroupRemotePreview(summary({ openPlan: null, lastMessage: { authorKind: 'system',
      authorName: 'Taylor', noticeCode: 'member-joined', preview: 'Fallback', createdAt: 50 } }));
    expect(preview).toBeUndefined();
  });

  it('uses creation for empty group ordering without publishing a creation notice or counting settings edits', () => {
    const group = summary({ createdAt: 70, updatedAt: 100, lastMessage: null, openPlan: null });
    expect(botGroupRemoteItem(group).display).toMatchObject({ timestamp: 70 });
    expect(botGroupRemoteItem(group).display.preview).toBeUndefined();
    expect(botGroupRemoteItem({ ...group, lastMessage: summary().lastMessage }).display.timestamp).toBe(70);
  });

  it('names who shared a thread reply, never the card text, the way the desktop sidebar does', () => {
    const share = (extra: Record<string, unknown>) => botGroupRemotePreview(summary({ openPlan: null,
      lastMessage: { authorName: '小满', preview: '', createdAt: 50, threadShare: true, ...extra } as never }));
    expect(share({ authorKind: 'bot' })).toMatchObject({ fallback: '小满 shared a thread reply', translations: { 'zh-CN': '小满 贴回了一条话题回复' } });
    expect(share({ authorKind: 'user', isSelf: false })).toMatchObject({ translations: { 'zh-CN': '小满 贴回了一条话题回复' } });
    expect(share({ authorKind: 'user', isSelf: true })).toMatchObject({ fallback: 'You shared a thread reply', translations: { 'zh-CN': '你贴回了一条话题回复' } });
  });

  it('always names who spoke for the phone, and reads a task card as 「[任务] 标题」', () => {
    const line = (lastMessage: Record<string, unknown>) => botGroupRemotePreview(summary({ openPlan: null,
      lastMessage: { createdAt: 50, preview: '周五前能合吗', ...lastMessage } as never }));
    expect(line({ authorKind: 'user', authorName: '小满', isSelf: false })).toMatchObject({ fallback: '小满: 周五前能合吗', translations: { 'zh-CN': '小满：周五前能合吗' } });
    expect(line({ authorKind: 'user', authorName: '我', isSelf: true })).toMatchObject({ fallback: 'You: 周五前能合吗', translations: { 'zh-CN': '你：周五前能合吗', ja: 'あなた: 周五前能合吗' } });
    expect(line({ authorKind: 'bot', authorName: '阿布', preview: '修登录', task: true }))
      .toMatchObject({ fallback: '阿布: [Task] 修登录', translations: { 'zh-CN': '阿布：[任务] 修登录', 'zh-TW': '阿布：[任務] 修登录' } });
  });

  it('sends the chat only to controllers that understand it, without host paths', async () => {
    const rich = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
    expect(rich.blocks?.[0]).toMatchObject({ primitive: BOT_GROUP_CHAT_PRIMITIVE });
    const data = rich.blocks![0]!.data as ReturnType<typeof botGroupRemoteChatData>;
    expect(data.projectDir).toBeNull();
    expect(data.projectDirName).toBe('site');
    expect(data.plans[0]!.workDir).toBeNull();
    expect(data.plans[0]!.branch).toBe('cindy/brave');
    expect(JSON.stringify(rich)).not.toContain('/Users/me');
    const plain = await remoteResourceRegistry.get(context, { client: client(), ref: ref('g1') });
    expect(plain.blocks?.[0]).toMatchObject({ primitive: 'markdown' });
    expect(plain.blocks?.[0]?.data).toBeUndefined();
    expect(plain.blocks?.[0]?.fallbackMarkdown).toContain('**阿布**: 写好了');
  });

  it('treats legacy phone failure-notice read actions as a safe no-op without writing failure read state', async () => {
    h.ownerDir = mkdtempSync(join(tmpdir(), 'cindy-phone-failure-'));
    try {
      const group = detail({ serverBacked: true });
      group.executionFailures = [1, 2].map(epoch => ({ executionId: 'run', epoch, updatedAt: 10, sourceMessageId: 'm1',
        botId: 'abu', botName: '阿布', code: 'RUNTIME_TIMEOUT', planId: null }));
      service.getGroup.mockResolvedValue({ ok: true, group });
      const request = { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') };
      const rich = await remoteResourceRegistry.get(context, request);
      const chat = rich.blocks![0]!.data as ReturnType<typeof botGroupRemoteChatData>;
      const ids = chat.messages.filter(message => message.runtimeFailureCode).map(message => message.id);
      expect(ids).toEqual(['execution-failure:run:1', 'execution-failure:run:2']);
      expect(chat.messages.filter(message => message.runtimeFailureCode).map(message => message.failureSourceMessageId)).toEqual(['m1', 'm1']);
      const read = (failureNoticeId: string, sourceMessageId = 'm1') => remoteResourceRegistry.invoke(context, { client: request.client,
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'read', resourceRef: request.ref, input: { failureNoticeId, sourceMessageId } });
      expect(await read(ids[0]!)).toEqual({ effects: [] });
      expect(await read('execution-failure:gone:1', 'm2')).toEqual({ effects: [] });
      expect(loadAcknowledgedBotReadState()).toEqual({});
      expect(service.chatServer.manage).not.toHaveBeenCalled();
    } finally {
      rmSync(h.ownerDir, { recursive: true, force: true });
      h.ownerDir = '';
    }
  });

  it.each(['AUTH_REQUIRED', 'RUNTIME_TIMEOUT'] as const)('projects current failures for existing phones without putting notices into the message cache (%s)', code => {
    const group = detail();
    const source = group.messages[0]!;
    group.executionFailures = [{ executionId: 'run', epoch: 1, sourceMessageId: source.id,
      botId: 'abu', botName: '阿布', code, reason: 'unclaimed_timeout', planId: null }];
    const notice = botGroupRemoteChatData(group).messages.find(message => message.id === 'execution-failure:run:1')!;
    expect(notice.runtimeFailureCode).toBe(code);
    expect(notice.runtimeFailureReason).toBe(code === 'RUNTIME_TIMEOUT' ? 'unclaimed_timeout' : undefined);
    expect(group.messages).not.toContainEqual(expect.objectContaining({ kind: 'notice' }));
    expect(botGroupRemoteChatData({ ...group, executionFailures: [] }).messages).toEqual(group.messages);
  });

  it.each(['member-joined', null] as const)('keeps system notices (%s) visible to old phones through the plain fallback', async noticeCode => {
    const joined = { ...detail().messages[0]!, kind: 'notice' as const, authorKind: 'system' as const,
      noticeCode, authorName: 'Taylor', content: 'Taylor joined the group' };
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ messages: [joined] }) });
    const plain = await remoteResourceRegistry.get(context, { client: client(), ref: ref('g1') });
    expect(plain.blocks?.[0]?.fallbackMarkdown).toBe('Taylor joined the group');
    const rich = botGroupRemoteChatData(detail({ messages: [joined] }));
    expect(rich.messages[0]).toMatchObject({ authorKind: 'system', noticeCode, authorName: 'Taylor' });
  });

  it('forwards personal settings and individual mention reads through the same owner API', async () => {
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true }) });
    service.chatServer.mask.mockResolvedValue({ ok: true, state: { revision: 3 } });
    service.chatServer.mentions.mockResolvedValue({ ok: true, mentions: [], hasMore: false });
    const action = { type: 'participate' };
    const invoke = (actionId: string, input: Record<string, unknown>) => remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, resourceRef: ref('g1'), actionId, input });
    expect(await invoke('mask', { action, operationId: 'personal-write' })).toMatchObject({ result: { state: { revision: 3 } } });
    expect(service.chatServer.mask).toHaveBeenCalledWith({ groupId: 'g1', action, operationId: 'personal-write' });
    await invoke('mask-mentions', { readIds: ['m2'], operationId: 'personal-read' });
    expect(service.chatServer.mentions).toHaveBeenCalledWith({ groupId: 'g1', readIds: ['m2'], operationId: 'personal-read' });
    expect(service.chatServer.manage).not.toHaveBeenCalled();
    h.ownerCurrent = () => false;
    await expect(invoke('mask', {})).rejects.toThrow('Account changed');
  });

  it('hands a phone the read list and the read marks of this computer, and refuses a group without them', async () => {
    const readers = { messageId: 'm2', eligibleCount: 1, readCount: 0, listed: true, readers: [] };
    service.chatServer.readers.mockResolvedValue({ ok: true, readers });
    const read = detail({ serverBacked: true, supportsMessageReaders: true,
      messages: detail().messages.map((m, index) => index === 0 ? { ...m, isSelf: true, readByOthers: true } : m) });
    service.getGroup.mockResolvedValue({ ok: true, group: read });
    const invoke = (input: Record<string, unknown>) => remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, resourceRef: ref('g1'), actionId: 'readers', input });
    expect(await invoke({ messageId: 'm2' })).toMatchObject({ result: { ok: true, readers }, effects: [] });
    expect(service.chatServer.readers).toHaveBeenCalledWith({ groupId: 'g1', messageId: 'm2' });
    expect(botGroupRemoteChatData(read)).toMatchObject({ supportsMessageReaders: true, messages: [{ readByOthers: true }, {}] });
    await expect(invoke({})).rejects.toThrow('UNSUPPORTED_OPERATION');
    service.chatServer.readers.mockResolvedValue({ ok: false, errorCode: 'GROUP_TOO_LARGE' });
    await expect(invoke({ messageId: 'm2' })).rejects.toThrow('GROUP_TOO_LARGE');
    service.chatServer.readers.mockResolvedValue({ ok: false, errorCode: 'MESSAGE_AUTHOR_REQUIRED' });
    await expect(invoke({ messageId: 'm2' })).rejects.toThrow('MESSAGE_AUTHOR_REQUIRED');
  });

  it('forwards native plugin cards from a phone with or without a caption', async () => {
    const group = detail({ serverBacked: true });
    service.getGroup.mockResolvedValue({ ok: true, group });
    const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
      data: { pluginId: 'c' + '1'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' };
    for (const text of ['', '试试这个']) {
      await remoteResourceRegistry.invoke(context, {
        client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'send', resourceRef: ref('g1'),
        input: { text, pluginCard, mentions: { all: false, botIds: [] }, clientId: 'plugin-' + text.length },
      });
      expect(service.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text, pluginCard }), { controllerDeviceId: 'phone-1' });
    }
    expect(botGroupRemoteChatData(group).supportsPluginCards).toBe(true);
    expect(botGroupRemoteChatData(group, false).supportsPluginCards).not.toBe(true);
    expect(botGroupRemoteChatData(detail({ serverBacked: false })).supportsPluginCards).not.toBe(true);
  });

  it('forwards actions to the group service and reports its error code when refused', async () => {
    const send = await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'send', resourceRef: ref('g1'),
      input: { text: '安排一下', title: '本周计划', mentions: { all: false, botIds: [] }, clientId: 'c1', division: true, quote: { messageId: 'm2' } },
    });
    expect(service.sendMessage).toHaveBeenCalledWith({
      groupId: 'g1', text: '安排一下', title: '本周计划', mentions: { all: false, botIds: [] }, clientId: 'c1', division: true, quote: { messageId: 'm2' },
    }, { controllerDeviceId: 'phone-1' });
    expect(send.effects).toEqual([{ kind: 'refresh-resource', ref: ref('g1') }]);

    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, latestFailureAt: 800 }) });
    const read = await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'read', resourceRef: ref('g1'), input: { messageId: 'm2', failureReadAt: 200 } });
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'read', messageId: 'm2' } });
    expect(read.effects).toEqual([]);
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'read', resourceRef: ref('g1'), input: { messageId: 'm2' } });
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'read', messageId: 'm2' } });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'read', resourceRef: ref('g1'), input: { messageId: 'm2', failureReadAt: -1 } })).rejects.toThrow('INVALID_PARAMS');

    service.getGroup.mockResolvedValueOnce({ ok: true, group: detail({ serverBacked: true, assistantComputers: [{ id: 'second', name: 'Windows' }] }) });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'assistantDevice', resourceRef: ref('g1'), input: { deviceId: 'second' } });
    expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'assistantDevice', deviceId: 'second' } });

    const waiting = detail({ serverBacked: true, assistantComputers: [{ id: 'second', name: 'Windows' }],
      assistantDeviceWaits: [{ executionId: 'e1', sourceMessageId: 'm1', requestText: 'Weekly report' }] });
    service.getGroup.mockResolvedValueOnce({ ok: true, group: waiting });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'cancelAssistantDeviceWait', resourceRef: ref('g1'), input: { executionId: 'e1' } });
    expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'cancelAssistantDeviceWait', executionId: 'e1' } });
    service.getGroup.mockResolvedValueOnce({ ok: true, group: waiting });
    service.chatServer.manage.mockClear();
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'cancelAssistantDeviceWait', resourceRef: ref('g1'), input: { executionId: 'someone-else' } })).rejects.toThrow();
    expect(service.chatServer.manage).not.toHaveBeenCalled();

    service.getGroup.mockResolvedValueOnce({ ok: true, group: detail({ serverBacked: true, supportsNotificationSettings: true, notificationMode: 'all' }) });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'notifications', resourceRef: ref('g1'), input: { mode: 'mentions' } });
    expect(service.chatServer.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'notifications', mode: 'mentions' } });

    await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'plan-continue', resourceRef: ref('g1'),
      input: { planId: 'p1' },
    });
    expect(service.continuePlan).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1' });
    await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'plan-edit', resourceRef: ref('g1'),
      input: { planId: 'p1', position: 0, action: 'skip', executionId: 'displayed-attempt' },
    });
    expect(service.editPlanStep).toHaveBeenCalledWith({ groupId: 'g1', planId: 'p1', position: 0,
      action: 'skip', executionId: 'displayed-attempt', botId: undefined });


    service.startPlan.mockResolvedValue({ ok: false, errorCode: 'PLAN_CLOSED', message: '已经开始了' });
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'plan-start', resourceRef: ref('g1'),
      input: { planId: 'p1' },
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'PLAN_CLOSED' });
  });

  it('projects and changes the computer handoff preference only for its manageable open work plan', async () => {
    const group = detail({ serverBacked: true, singleSpeaker: true,
      openPlan: { id: 'p1', kind: 'work', status: 'proposed', currentStep: null, stepCount: 1, currentBotName: null, currentStepStatus: null } });
    group.plans[0] = { ...group.plans[0]!, kind: 'work', status: 'proposed', canManage: true, autoContinue: false, revision: 7 };
    expect(botGroupRemoteChatData(group).plans[0]!.canSetAutoContinue).toBe(true);
    service.getGroup.mockResolvedValue({ ok: true, group });
    for (const autoContinue of [true, false]) {
      await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        resourceRef: ref('g1'), actionId: 'plan-auto-continue', input: { planId: 'p1', autoContinue, expectedPlanRevision: 7 } });
      expect(service.updateGroup).toHaveBeenLastCalledWith({ groupId: 'g1', autoContinue });
    }
    service.updateGroup.mockClear();
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: ref('g1'), actionId: 'plan-auto-continue', input: { planId: 'p1', autoContinue: true, expectedPlanRevision: 6 } })).rejects.toMatchObject({ message: 'PRECONDITION_FAILED' });
    expect(service.updateGroup).not.toHaveBeenCalled();
  });

  it.each(['talk', 'closed', 'not-originating-here', 'denied', 'archived', 'other-plan', 'invalid-value'] as const)('refuses handoff changes for %s before writing a local preference', async scenario => {
    const group = detail({ serverBacked: true, singleSpeaker: true,
      openPlan: { id: 'p1', kind: 'work', status: 'running', currentStep: 0, stepCount: 1, currentBotName: '阿布', currentStepStatus: 'running' } });
    group.plans[0] = { ...group.plans[0]!, kind: scenario === 'talk' ? 'talk' : 'work', status: scenario === 'closed' ? 'done' : 'running',
      canManage: scenario !== 'denied', ...(scenario === 'not-originating-here' ? {} : { autoContinue: false }) };
    if (scenario === 'archived') group.archived = true;
    if (scenario === 'other-plan') group.openPlan = null;
    if (scenario !== 'invalid-value') expect(botGroupRemoteChatData(group).plans[0]!.canSetAutoContinue).toBe(false);
    service.getGroup.mockResolvedValue({ ok: true, group });
    await expect(remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      resourceRef: ref('g1'), actionId: 'plan-auto-continue', input: { planId: 'p1', autoContinue: scenario === 'invalid-value' ? 'true' : true } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(service.updateGroup).not.toHaveBeenCalled();
  });

  it('never lets a phone set a folder or reach a hidden teammate', async () => {
    await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'update', resourceRef: ref('g1'),
      input: { name: '新名字', projectDir: '/etc', organizerBotId: 'abu' },
    });
    expect(service.updateGroup).toHaveBeenCalledWith({ groupId: 'g1', name: '新名字', organizerBotId: 'abu' });
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'set-members', resourceRef: ref('g1'),
      input: { botIds: ['mimi', 'ghost'] },
    })).rejects.toMatchObject({ message: 'MEMBER_UNAVAILABLE' });
    expect(service.setMembers).not.toHaveBeenCalled();
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'create',
      input: { name: '新群', botIds: ['mimi', 'ghost'] },
    })).rejects.toMatchObject({ message: 'MEMBER_UNAVAILABLE' });
    service.getGroup.mockResolvedValue({
      ok: true,
      group: detail({ members: [...summary().members, { botId: 'ghost', name: '隐藏', avatar: '', avatarColor: '', status: 'active' }] }),
    });
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'stop', resourceRef: ref('g1'),
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(service.stopRound).not.toHaveBeenCalled();
  });

  it('preserves mixed membership, validates additions and removes a human by actor id', async () => {
    const members: BotGroupSummary['members'] = [
      { botId: 'mimi', actorId: 'cloud-mimi', actorKind: 'bot', isOwned: true, name: 'Mimi', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'person', actorId: 'actor-person', actorKind: 'human', isOwned: false, name: 'Guest', avatar: '', avatarColor: '', status: 'active' },
      { botId: 'foreign', actorId: 'actor-foreign', actorKind: 'bot', isOwned: false, name: 'Foreign', avatar: '', avatarColor: '', status: 'active' },
    ];
    service.getGroup.mockResolvedValue({ ok: true, group: detail({ serverBacked: true, members }) });
    const invoke = (actionId: string, input: Record<string, unknown>) => remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId, resourceRef: ref('g1'), input,
    });
    await invoke('set-members', { botIds: ['mimi', 'person', 'foreign', 'abu'] });
    expect(service.setMembers).toHaveBeenLastCalledWith({ groupId: 'g1', botIds: ['mimi', 'person', 'foreign', 'abu'] });
    for (const added of ['ghost', 'missing'])
      await expect(invoke('set-members', { botIds: ['mimi', 'person', added] })).rejects.toMatchObject({ message: 'MEMBER_UNAVAILABLE' });
    await expect(invoke('update', { organizerBotId: 'person' })).rejects.toMatchObject({ message: 'MEMBER_UNAVAILABLE' });
    await invoke('update', { organizerBotId: 'foreign' });
    expect(service.updateGroup).toHaveBeenLastCalledWith({ groupId: 'g1', organizerBotId: 'foreign' });
    await invoke('plan-edit', { planId: 'p1', position: 0, action: 'reassign', botId: 'foreign' });
    expect(service.editPlanStep).toHaveBeenLastCalledWith({ groupId: 'g1', planId: 'p1', position: 0, action: 'reassign', botId: 'foreign' });
    await expect(invoke('plan-edit', { planId: 'p1', position: 0, action: 'reassign', botId: 'person' })).rejects.toThrow('MEMBER_UNAVAILABLE');
    await invoke('remove-member', { actorId: 'actor-person' });
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'member', action: 'remove', actorId: 'actor-person' } });
    service.chatServer.manage.mockResolvedValueOnce({ ok: false, errorCode: 'ROLE_REQUIRED' });
    await expect(invoke('remove-member', { actorId: 'actor-person' })).rejects.toThrow('PERMISSION_DENIED');
    service.chatServer.manage.mockClear();
    await expect(invoke('remove-member', { actorId: 'not-a-member' })).rejects.toThrow('NOT_FOUND');
    expect(service.chatServer.manage).not.toHaveBeenCalled();
    h.ownerCurrent = () => false;
    await expect(invoke('remove-member', { actorId: 'actor-person' })).rejects.toThrow('Account changed');
    expect(service.chatServer.manage).not.toHaveBeenCalled();
  });

  it('passes a phone’s attachments on with the phone that sent them', async () => {
    const attachments = [{ id: 'a1', name: 'photo.jpg', path: 'cindy-peer-attach://x', category: 'image', mimeType: 'image/jpeg' }];
    await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'send', resourceRef: ref('g1'),
      input: { text: '', mentions: { all: false, botIds: [] }, clientId: 'c2', attachments },
    });
    expect(service.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 'g1', text: '', clientId: 'c2', attachments }),
      { controllerDeviceId: 'phone-1' },
    );
  });

  it('shows attachments without host paths, and names them for older phones', async () => {
    const withAttachments = detail({
      messages: [{
        id: 'm1', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: null, authorName: '', content: '',
        mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], createdAt: 10,
        attachments: [
          { id: 'a1', name: 'photo.png', category: 'image', mimeType: 'image/png', size: 3, url: `cindy-media://blobs/${'a'.repeat(64)}.png`, path: null },
          { id: 'a2', name: '需求.pdf', category: 'pdf', mimeType: 'application/pdf', size: 4, url: null, path: '/Users/me/Desktop/需求.pdf' },
        ],
      }],
    });
    service.getGroup.mockResolvedValue({ ok: true, group: withAttachments });
    const rich = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
    const data = rich.blocks![0]!.data as ReturnType<typeof botGroupRemoteChatData>;
    expect(data.supportsAttachments).toBe(true);
    expect(data.messages[0]!.attachments.map((attachment) => [attachment.name, attachment.url, attachment.path])).toEqual([
      ['photo.png', `cindy-media://blobs/${'a'.repeat(64)}.png`, null],
      ['需求.pdf', null, null],
    ]);
    expect(JSON.stringify(rich)).not.toContain('/Users/me');
    const plain = await remoteResourceRegistry.get(context, { client: client(), ref: ref('g1') });
    expect(plain.blocks?.[0]?.fallbackMarkdown).toContain('📎 photo.png 📎 需求.pdf');
  });

  it('keeps host paths off the attachments of shared thread replies', async () => {
    const file: BotGroupAttachment = { id: 'a2', name: '需求.pdf', category: 'pdf', mimeType: 'application/pdf', size: 4, url: null, path: '/Users/me/cache/需求.pdf' };
    const share: BotGroupThreadShareView = {
      messageId: 'r1', threadRootId: 'm1', status: 'available', authorKind: 'bot', authorBotId: 'abu', authorName: '阿布',
      sharedByAuthor: false, content: '附件在这', attachments: [file], createdAt: 20, edited: false,
    };
    service.getGroup.mockResolvedValue({ ok: true, group: detail({
      messages: [{ ...detail().messages[0]!, id: 's1', threadShare: share }],
      threadShareUpdates: { s0: { ...share, messageId: 'r0' } },
    }) });
    const rich = await remoteResourceRegistry.get(context, { client: client([BOT_GROUP_CHAT_PRIMITIVE]), ref: ref('g1') });
    const data = rich.blocks![0]!.data as ReturnType<typeof botGroupRemoteChatData>;
    expect(data.messages[0]!.threadShare!.attachments).toEqual([{ ...file, path: null }]);
    expect(data.threadShareUpdates!.s0!.attachments).toEqual([{ ...file, path: null }]);
    expect(JSON.stringify(rich)).not.toContain('/Users/me/cache');
  });

  it('writes nothing once the computer has switched accounts during the checks', async () => {
    h.ownerCurrent = () => false;
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'create',
      input: { name: '新群', botIds: ['mimi', 'abu'] },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(service.createGroup).not.toHaveBeenCalled();
    await expect(remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'set-members', resourceRef: ref('g1'),
      input: { botIds: ['mimi', 'abu'] },
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(service.setMembers).not.toHaveBeenCalled();
  });

  it('applies the same member rule to anything else a phone hears about a group', async () => {
    await expect(botGroupMembersVisibleRemotely(['mimi', 'abu'])).resolves.toBe(true);
    await expect(botGroupMembersVisibleRemotely(['mimi', 'ghost'])).resolves.toBe(false);
    await expect(botGroupMembersVisibleRemotely(['mimi', 'gone'])).resolves.toBe(false);
  });

  it('creates a group and navigates the phone to it', async () => {
    service.createGroup.mockResolvedValue({ ok: true, groupId: 'g9' });
    const created = await remoteResourceRegistry.invoke(context, {
      client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, actionId: 'create',
      input: { name: '新群', botIds: ['mimi', 'abu'] },
    });
    expect(service.createGroup).toHaveBeenCalledWith({ name: '新群', botIds: ['mimi', 'abu'] });
    expect(created.effects).toEqual([
      { kind: 'refresh-collection', collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
      { kind: 'navigate', target: { kind: 'resource', ref: ref('g9') } },
    ]);
  });
  it('forwards explicit dissolution and leave separately from compatibility archive/delete', async () => {
    const group = detail({ serverBacked: true, revision: 5, supportsDissolve: true });
    group.members[0] = { ...group.members[0], actorId: 'self', isSelf: true, isOwned: true, role: 'owner' };
    service.getGroup.mockResolvedValue({ ok: true, group });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'dissolve', resourceRef: ref('g1'), input: { expectedRevision: 5 } });
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'dissolve', expectedRevision: 5 } });
    await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'leave', resourceRef: ref('g1') });
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'member', actorId: 'self', action: 'leave' } });
    expect(service.deleteGroup).not.toHaveBeenCalled();
  });
  it('allows personal removal after leave through the account-authorized server service', async () => {
    service.getGroup.mockResolvedValue({ ok: false, errorCode: 'NOT_FOUND' });
    const listState = { conversationId: 'g1', hidden: true, revision: 4 };
    service.chatServer.manage.mockResolvedValue({ ok: true, listState });
    const result = await remoteResourceRegistry.invoke(context, { client: client(), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      actionId: 'hide', resourceRef: ref('g1') });
    expect(result.result).toEqual({ listState });
    expect(service.getGroup).not.toHaveBeenCalled();
    expect(service.chatServer.manage).toHaveBeenLastCalledWith({ groupId: 'g1', action: { type: 'hide' } });
    expect(service.deleteGroup).not.toHaveBeenCalled();
  });

  it('emits an external badge on remote list items only when group.external is true', () => {
    const internalItem = botGroupRemoteItem(summary());
    const externalItem = botGroupRemoteItem(summary({ external: true, orgName: '星辰科技' }));
    expect(internalItem.display.badges).toBeUndefined();
    expect(externalItem.display.badges).toEqual([
      expect.objectContaining({ tone: 'external', label: expect.objectContaining({ fallback: 'External' }) }),
    ]);
    expect(externalItem.revision).not.toBe(internalItem.revision);
  });

  it('projects assistantSessionIds onto remote group item links and updates revision', () => {
    const withoutAssistant = botGroupRemoteItem(summary());
    const withAssistant = botGroupRemoteItem(summary({ assistantSessionIds: ['s-group-1', 'dev-b::s-group-2'] }));
    expect(withAssistant.links).toEqual(expect.arrayContaining([
      { rel: 'assistant-session', target: { kind: 'session', sessionId: 's-group-1' } },
      { rel: 'assistant-session', target: { kind: 'session', sessionId: 'dev-b::s-group-2' } },
    ]));
    expect(withAssistant.revision).not.toBe(withoutAssistant.revision);
  });

  it('keeps the item revision within the mobile limit for a busy group', () => {
    const sessionIds = Array.from({ length: 200 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    const busy = botGroupRemoteItem(summary({ assistantSessionIds: sessionIds }));
    const changed = botGroupRemoteItem(summary({ assistantSessionIds: [...sessionIds.slice(0, 199), 'replaced'] }));
    expect(busy.revision.length).toBeLessThanOrEqual(1_024);
    expect(changed.revision).not.toBe(busy.revision);
  });

  it('coalesces concurrent remote list requests into one listGroups fetch while applying per-request filters', async () => {
    let release!: (value: { ok: true; groups: BotGroupSummary[] }) => void;
    service.listGroups.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));

    const first = remoteResourceRegistry.list(context, {
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      query: '官网',
      client: client(),
    });
    const second = remoteResourceRegistry.list({ controllerDeviceId: 'tablet-2' }, {
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      query: '产品',
      client: client(),
    });
    const third = remoteResourceRegistry.list({ controllerDeviceId: 'mac-3' }, {
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      limit: 1,
      client: client(),
    });

    expect(service.listGroups).toHaveBeenCalledTimes(1);
    release({
      ok: true,
      groups: [
        summary({ id: 'g1', name: '官网介绍页' }),
        summary({ id: 'g2', name: '产品评审' }),
      ],
    });

    const [r1, r2, r3] = await Promise.all([first, second, third]);
    expect(r1.items.map(item => item.ref.id)).toEqual(['g1']);
    expect(r2.items.map(item => item.ref.id)).toEqual(['g2']);
    expect(r3.items.map(item => item.ref.id)).toEqual(['g1']);

    service.listGroups.mockResolvedValueOnce({ ok: true, groups: [summary({ id: 'g3', name: '新群' })] });
    const after = await remoteResourceRegistry.list(context, {
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      client: client(),
    });
    expect(service.listGroups).toHaveBeenCalledTimes(2);
    expect(after.items.map(item => item.ref.id)).toEqual(['g3']);
    expect(after.revision).toMatch(/^[0-9a-f]{32}$/);
    expect(after.revision).not.toBe(r1.revision);
  });

  it('releases single-flight slots on rejection and invalidation without clobbering newer requests', async () => {
    const flight = createSingleFlightMap<string, string>();
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (value: string) => void;
    const loader = vi.fn<() => Promise<string>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const p1 = flight.run('k', loader);
    const p1Joined = flight.run('k', loader);
    expect(p1Joined).toBe(p1);
    expect(loader).toHaveBeenCalledTimes(1);

    flight.delete('k');
    const p2 = flight.run('k', loader);
    expect(p2).not.toBe(p1);
    expect(loader).toHaveBeenCalledTimes(2);

    rejectFirst(new Error('boom'));
    await expect(p1).rejects.toThrow('boom');
    expect(flight.run('k', loader)).toBe(p2);

    resolveSecond('ok');
    await expect(p2).resolves.toBe('ok');
  });

});
