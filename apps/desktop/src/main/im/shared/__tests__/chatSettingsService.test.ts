import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  root: '',
  projects: [] as Array<{ workingDir: string; displayName: string; latestActivityMs: number }>,
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/never-used-here' } }));
vi.mock('../../../appSessionState', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../appSessionState')>()),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'test_account', ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', 'owner-1', ...parts),
}));
vi.mock('../controlProjects', () => ({
  listProjectsForControl: vi.fn(async () => h.projects),
}));
vi.mock('../../defaultSessionSettings', () => ({ getImDefaultEffortFor: vi.fn(() => 'high') }));
vi.mock('../../defaultSettingsStore', () => ({ readImDefaultSettings: () => ({ groupPermissionMode: 'auto' }) }));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));

import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { readImDefaultSettings } from '../../defaultSettingsStore';

bindImRuntimeFixture({ readDefaults: readImDefaultSettings });

let db: ReturnType<typeof drizzle>;
vi.mock('../../../localDb/client/current', () => ({ getDbClient: () => ({ drizzle: db }) }));

const { encodeFeishuLaneUserId, encodeWecomGroupLane } = await import('@cindy/im');
const { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } = await import('../../../localDb/schema');
const { IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT, parseImChatSettingsPatch } = await import('../../../../shared/imChatSettings');
const { imChatRouteOverride, readCompanionImChatModel, withImChatOverrides } = await import('../chatOverrides');
const { listImChatSettingsForUi, saveImChatSettings, resumeImChatMembers, ImChatSettingsError } =
  await import('../chatSettingsService');
const { projectToken } = await import('../projectToken');
const { writeImChatSettings, __testing: storeTesting } = await import('../chatSettingsStore');
const { setImProjectPorts } = await import('../imProjectPorts');
const { registerBotImChatSourceResolver, registerImChatSource } = await import('../chatSources');
const { feishuBotGroups, cachedFeishuGroupAvatar, __testing } = await import('../../feishu/groupList');
const { createPersonalGuestGate, __testing: gateTesting } = await import('../guestGate');
const { writePersonalChannelChoice } = await import('../personalChannelStore');

function createTableSql(table: Parameters<typeof getTableConfig>[0]): string {
  const config = getTableConfig(table);
  const cols = config.columns.map((col) => {
    const parts = [`"${col.name}"`, col.getSQLType()];
    if (col.primary) parts.push('PRIMARY KEY');
    if (col.notNull) parts.push('NOT NULL');
    const dflt = col.default;
    if (dflt !== undefined && typeof dflt !== 'object') {
      parts.push(`DEFAULT ${typeof dflt === 'string' ? `'${dflt}'` : Number(dflt)}`);
    }
    return parts.join(' ');
  });
  return `CREATE TABLE "${config.name}" (${cols.join(', ')})`;
}

function fakeIm(callApi: (args: unknown) => Promise<Record<string, unknown>>) {
  const im = { callApi: vi.fn(callApi) };
  registerImChatSource('feishu', {
    botId: () => 'cli_bot',
    connected: () => true,
    remote: (refresh) => feishuBotGroups(im as never, 'cli_bot', refresh),
    cachedAvatar: cachedFeishuGroupAvatar,
  });
  return im;
}

function groupsOf<T extends { kind: string }>(list: { chats: T[] }): T[] {
  return list.chats.filter((chat) => chat.kind !== 'dm');
}

let projectDir = '';
beforeEach(async () => {
  h.root = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-group-service-'));
  projectDir = path.join(h.root, 'project-a');
  h.projects = [{ workingDir: projectDir, displayName: 'project-a', latestActivityMs: 1 }];
  const raw = new Database(':memory:');
  raw.exec([botProfiles, botProfileVersions, sessions, botSessionLinks, messages].map(createTableSql).join(';'));
  db = drizzle(raw);
  __testing.resetCache();
  storeTesting.resetCache();
  gateTesting.reset();
});

afterEach(async () => {
  setImProjectPorts(null);
  await fs.rm(h.root, { recursive: true, force: true });
});

describe('im chat settings service', () => {
  it('reads the live companion default after upgrading a Telegram profile and keeps effort independent', async () => {
    const { createBotModelChainStore } = await import('../../../maker-host/bot-model-chain-settingsCore');
    const store = createBotModelChainStore({
      legacyUserDataDir: () => h.root, readProviders: async () => [], availableAgents: () => new Set(),
      modelVisibilityOverride: () => undefined, log: { info: vi.fn(), warn: vi.fn() },
    });
    const old = { harness: 'codex', model: 'snapshot', modelGroup: 'previous', providerId: 'old', effort: 'high' };
    const profile = { modelChain: [old], modelChainOverride: null, modelOverride: null };
    const options = { rootPath: h.root };
    const current = { harness: 'pi', model: 'current', providerId: 'new', effort: 'medium', modelGroup: 'live-group' };
    await store.writeBotModelChainSettings([current], options);
    await db.insert(botProfiles).values({ id: 'b', displayName: 'Example', createdAt: 1, updatedAt: 1 });
    await db.insert(botProfileVersions).values({ id: 'v', botId: 'b', version: 1, createdAt: 1, capabilitiesJson: JSON.stringify(profile) });
    const unregister = registerBotImChatSourceResolver(() => ({
      botId: () => 'tg-demo', connected: () => true, companionBotId: () => 'b',
      known: async () => [{ chatId: '-10099', name: 'Example', avatarUrl: null, kind: 'group' as const }],
    }));
    const connectionId = '0000000000c1';
    const list = () => listImChatSettingsForUi('telegram', {
      connectionId, readCompanionRoute: async config => (await store.readEffectiveBotModelChain(config, options))[0] ?? null,
    });
    const lane = () => readCompanionImChatModel('b', 'channel', 'im:telegram:tg-demo:g:-10099');
    try {
      const first = await list();
      expect(first.chats.map(c => c.route)).toEqual([null, null]);
      expect(first.companionDefaults?.route).toMatchObject({ agentKind: 'pi', model: 'current', providerId: 'new', modelGroup: 'live-group' });
      const patch = parseImChatSettingsPatch({ route: null, inheritedEffort: 'low' });
      await saveImChatSettings('telegram', '-10099', patch, null, undefined, connectionId);
      await saveImChatSettings('telegram', '-10099', { permissionMode: 'ask' }, null, undefined, connectionId);
      storeTesting.resetCache();
      expect(lane()).toEqual({ route: null, inheritedEffort: 'low' });
      await store.writeBotModelChainSettings([{ ...current, model: 'next', modelGroup: 'next-group' }], options);
      const next = await list();
      expect(next.companionDefaults?.route?.model).toBe('next');
      expect(next.chats[1]).toMatchObject({ route: null, inheritedEffort: 'low' });
      await saveImChatSettings('telegram', '-10099', { route: null }, null, undefined, connectionId);
      expect(lane().inheritedEffort).toBeUndefined();
      const stale = { agentKind: 'codex', providerId: 'old', model: 'old', agentDeviceId: null, effort: 'high', modelGroup: 'removed' } as const;
      await saveImChatSettings('telegram', '-10099', { route: stale }, null, undefined, connectionId);
      expect((await list()).chats[1]?.route).toBeNull();
      expect(lane().route?.modelGroup).toBe('removed');
      await saveImChatSettings('telegram', '-10099', { route: { ...stale, modelGroup: null } }, null, undefined, connectionId);
      expect((await list()).chats[1]?.route?.model).toBe('old');
      expect(() => parseImChatSettingsPatch({ inheritedEffort: 'invalid' })).toThrow('IM_CHAT_SETTINGS_INVALID');
    } finally {
      unregister();
    }
  });

  it('requires a fresh group-specific opt-in and rechecks live identity across tasks, topics and restarts', async () => {
    const { feishuMemberBinding } = await import('../../feishu/memberAccessCore');
    const { buildFeishuAdapterCore } = await import('../../feishu/adapterCore');
    let owner = 'ou_owner';
    let binding = 'first';
    let connected = true;
    const im = {
      getStatus: () => ({ kind: connected ? 'connected' : 'disconnected', appId: 'cli_bot' }),
      getBotAppId: () => 'cli_bot', getOwnerOpenId: () => owner, getService: () => 'feishu',
      cardBindingGeneration: () => binding, onStatusChange: () => () => {},
    } as unknown as import('@cindy/im').FeishuIM;
    const adapter = buildFeishuAdapterCore(im, {} as never, {} as never);
    registerImChatSource('feishu', {
      botId: () => 'cli_bot', connected: () => true,
      memberAccessBinding: create => feishuMemberBinding(im, create),
    });
    const scope = (member: string, chatId = 'oc_a', threadId = '', contextId = 'cli_bot') => {
      const result = adapter.channelToolScopeFor!({
        invoked: true, senderId: encodeFeishuLaneUserId(chatId, threadId), chatId, contextId,
        messageId: 'om_sample', speaker: { id: member, isOwner: member === owner, name: '' },
      } as import('@cindy/im').IMMessageEvent);
      if (result?.channel !== 'feishu') throw new Error('missing scope');
      return result;
    };
    const save = (patch: unknown, id = 'oc_a') => saveImChatSettings('feishu', id, parseImChatSettingsPatch(patch), null);
    const full = { permissionMode: 'bypassPermissions', members: true };
    const first = await save(full);
    const { writeImChatSettings } = await import('../chatSettingsStore');
    writeImChatSettings('feishu', 'cli_bot', 'oc_a', { memberPermission: 'all' }, null);
    expect(groupsOf(await listImChatSettingsForUi('feishu')).find(g => g.chatId === 'oc_a')?.memberPermission).toBe('default');
    const enable = { memberPermission: 'all' };
    expect(first.memberPermission).toBe('default');
    expect(scope('ou_a').memberFullAccess).toBeUndefined();
    await expect(save(enable, 'oc_b')).rejects.toThrow();
    await save(full, 'oc_b');
    await expect(save(enable, '@dm')).rejects.toThrow();
    const on = await save(enable);
    expect(on.memberPermission).toBe('all');
    expect(on).not.toHaveProperty('memberFullAccessGrant');
    storeTesting.resetCache();
    expect(groupsOf(await listImChatSettingsForUi('feishu')).find(g => g.chatId === 'oc_a')?.memberPermission).toBe('all');
    expect(scope('ou_owner')).toMatchObject({ requesterIsOwner: true });
    expect(scope('ou_owner').memberFullAccess).toBeUndefined();
    expect(scope('').memberFullAccess).toBeUndefined();
    expect(scope('ou_a', 'oc_b').memberFullAccess).toBeUndefined();
    expect(scope('ou_a', 'oc_a', '', 'cli_other').memberFullAccess).toBeUndefined();
    const group = scope('ou_a');
    const topic = scope('ou_b', 'oc_a', 'omt_sample');
    expect(group.requesterIsOwner).toBe(false);
    expect(group.memberFullAccess?.current()).toBe(true);
    expect(topic.memberFullAccess?.current()).toBe(true);
    const revoked = vi.fn();
    const cleanup = [group, topic].map(s => s.memberFullAccess!.watch(() => revoked()));
    await save(enable);
    expect(revoked).not.toHaveBeenCalled();
    expect(group.memberFullAccess?.current()).toBe(true);
    connected = false;
    expect(group.memberFullAccess?.current()).toBe(false);
    const offline = groupsOf(await listImChatSettingsForUi('feishu')).find(g => g.chatId === 'oc_a');
    expect(offline?.memberPermission).toBe('all');
    await save({ memberPermission: 'default' });
    connected = true;
    expect(revoked).toHaveBeenCalledTimes(2);
    cleanup.forEach(stop => stop());
    await save(enable);
    expect(group.memberFullAccess?.current()).toBe(false);
    const pending = scope('ou_b').memberFullAccess!;
    const onDowngrade = vi.fn();
    const stop = pending.watch(onDowngrade);
    expect((await save({ permissionMode: 'auto' })).memberPermission).toBe('default');
    expect((await save(full)).memberPermission).toBe('default');
    expect(onDowngrade).toHaveBeenCalledOnce();
    expect(pending.current()).toBe(false);
    stop();
    const activate = async () => { await save(enable); };
    await activate();
    await save({ members: false });
    expect((await save(full)).memberPermission).toBe('default');
    await activate();
    owner = 'ou_new';
    expect(groupsOf(await listImChatSettingsForUi('feishu')).find(g => g.chatId === 'oc_a')?.memberPermission).toBe('default');
    expect(scope('ou_b').memberFullAccess).toBeUndefined();
    await activate();
    binding = 'second';
    expect(scope('ou_b').memberFullAccess).toBeUndefined();
    await activate();
    writePersonalChannelChoice('feishu', { companionBotId: 'other' });
    expect(scope('ou_b').memberFullAccess).toBeUndefined();
    writePersonalChannelChoice('feishu', { companionBotId: null });
    expect(scope('ou_b').memberFullAccess).toBeUndefined();
  });

  it('stores quoted video opt-in for one Feishu group without changing member access', async () => {
    fakeIm(async () => ({ items: [] }));
    expect(() => parseImChatSettingsPatch({ receiveTopicVideos: 'true' })).toThrow('IM_CHAT_SETTINGS_INVALID');
    const patch = parseImChatSettingsPatch({ receiveTopicVideos: true });
    await expect(saveImChatSettings('feishu', '@dm', patch, null)).rejects.toThrow('IM_CHAT_SETTINGS_INVALID');
    await saveImChatSettings('feishu', 'oc_a', patch, null);
    await saveImChatSettings('feishu', 'oc_b', { members: true }, null);
    storeTesting.resetCache();
    const groups = groupsOf(await listImChatSettingsForUi('feishu'));
    expect(groups.find(g => g.chatId === 'oc_a')).toMatchObject({ receiveTopicVideos: true, members: false });
    expect(groups.find(g => g.chatId === 'oc_b')?.receiveTopicVideos).toBe(false);
    await saveImChatSettings('feishu', 'oc_a', { receiveTopicVideos: false }, null);
    storeTesting.resetCache();
    expect(groupsOf(await listImChatSettingsForUi('feishu')).map(g => g.chatId)).toEqual(['oc_b']);
  });

  it('keeps companion approval, model, project and member permission scoped to the selected companion and chat', async () => {
    fakeIm(async () => ({ items: [] }));
    await saveImChatSettings('feishu', 'oc_a', { permissionMode: 'bypassPermissions', members: true, memberPermission: 'all' }, '群 A');
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const notify = vi.fn(async () => {});
    const event = {
      contextId: 'cli_bot',
      senderId: encodeFeishuLaneUserId('oc_a', ''),
    } as Parameters<typeof gate.admit>[0];

    writePersonalChannelChoice('feishu', { companionBotId: 'companion-a' });
    expect(groupsOf(await listImChatSettingsForUi('feishu'))).toMatchObject([
      { chatId: 'oc_a', permissionMode: null, members: false, memberPermission: 'default' },
    ]);
    expect(await gate.admit(event, notify)).toBe(false);
    await expect(saveImChatSettings('feishu', 'oc_a', { memberPermission: 'all' }, '群 A'))
      .rejects.toThrow('IM_CHAT_SETTINGS_INVALID');
    expect(await saveImChatSettings('feishu', 'oc_a', {
      permissionMode: 'bypassPermissions',
      members: true,
      memberPermission: 'all',
      receiveTopicVideos: true,
    }, '群 A')).toMatchObject({
      permissionMode: 'bypassPermissions',
      members: true,
      memberPermission: 'all',
      receiveTopicVideos: true,
    });
    expect(await gate.admit(event, notify)).toBe(true);
    expect(await gate.admit({ ...event, senderId: encodeFeishuLaneUserId('oc_b', '') }, notify)).toBe(false);

    writePersonalChannelChoice('feishu', { companionBotId: 'companion-b' });
    expect(await gate.admit(event, notify)).toBe(false);
    expect(groupsOf(await listImChatSettingsForUi('feishu'))).toMatchObject([
      { chatId: 'oc_a', permissionMode: null, members: false, memberPermission: 'default' },
    ]);
    writePersonalChannelChoice('feishu', { companionBotId: null });
    expect(groupsOf(await listImChatSettingsForUi('feishu'))).toMatchObject([
      { chatId: 'oc_a', permissionMode: 'bypassPermissions', members: true, memberPermission: 'all' },
    ]);
    writePersonalChannelChoice('feishu', { companionBotId: 'companion-a' });
    expect(await saveImChatSettings('feishu', 'oc_a', { members: false }, '群 A'))
      .toMatchObject({ members: false, memberPermission: 'default' });
    expect(await gate.admit(event, notify)).toBe(false);
  });

  it('prevents Mode B Telegram member enablement from leaking into Mode A and supports groupActivation', async () => {
    const approval = new Map<string, boolean>([['-100333', false]]);
    const activation = new Map<string, 'mention' | 'always'>([['-100333', 'mention']]);
    registerImChatSource('telegram', {
      botId: () => 'bot1',
      connected: () => true,
      known: async () => [{ chatId: '-100333', name: '同步群', avatarUrl: null, kind: 'group' as const }],
      members: {
        get: (chatId) => approval.get(chatId) === true,
        set: (chatId, on) => { approval.set(chatId, on); return true; },
      },
      groupActivation: {
        get: (chatId) => activation.get(chatId) ?? 'mention',
        set: (chatId, mode) => { activation.set(chatId, mode); },
      },
    });

    writePersonalChannelChoice('telegram', { companionBotId: 'companion-a' });
    expect(await saveImChatSettings('telegram', '-100333', { members: true, memberPermission: 'all', groupActivation: 'always' }, '同步群'))
      .toMatchObject({ members: true, memberPermission: 'all', groupActivation: 'always' });

    writePersonalChannelChoice('telegram', { companionBotId: null });
    expect(groupsOf(await listImChatSettingsForUi('telegram'))).toMatchObject([
      { chatId: '-100333', members: false, memberPermission: 'default', groupActivation: 'always' },
    ]);
    expect(await saveImChatSettings('telegram', '-100333', { members: true }, '同步群'))
      .toMatchObject({ members: true, memberPermission: 'default' });
  });

  it('群名单读不到时退回机器人用过的群, 已保存设置的群也列出, 移出侧栏的项目标为不可用', async () => {
    await db.insert(sessions).values({
      id: 'feishu_cli_bot_g-oc_used',
      title: '飞书 · 用过的群',
      source: 'feishu',
      feishuBotAppId: 'cli_bot',
      feishuOpenId: 'g/oc_used',
      createdAt: 1,
      updatedAt: 1,
    } as typeof sessions.$inferInsert);
    writeImChatSettings('feishu', 'cli_bot', 'oc_saved', { projectDir: path.join(h.root, 'gone') }, '旧群');
    const im = fakeIm(async () => {
      throw Object.assign(new Error('no scope'), { code: 99991672 });
    });

    const list = await listImChatSettingsForUi('feishu');

    expect(list.source).toBe('local');
    expect(list.listError).toBe('permission');
    expect(groupsOf(list).map((g) => [g.chatId, g.name])).toEqual([
      ['oc_used', '飞书 · 用过的群'],
      ['oc_saved', '旧群'],
    ]);
    expect(groupsOf(list)[1]!.project).toMatchObject({ available: false, name: 'gone' });
    expect(JSON.stringify(list)).not.toContain(h.root);
  });

  it('shows members as allowed for groups each buddy already served, including delegated iMessage groups', async () => {
    const at = IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT - 1;
    const chatIds = ['any;+;own', 'any;+;delegated', 'any;+;new'];
    const buddyOf = (chatId: string) => chatId === 'any;+;delegated' ? 'buddy-b' : 'buddy-a';
    const file = path.join(h.root, 'owners', 'owner-1', 'bot-im-connections.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ connections: { '0000000000c1': {
      botId: 'buddy-a', channel: 'imessage', createdAt: at, botContextId: 'imsg_bot',
      iMessageGroupRoutes: { 'any;+;delegated': {
        botId: 'buddy-b', revision: '0000000000d1', authorization: 'a'.repeat(64), replyMode: 'mention',
      } },
    } } }));
    for (const chatId of chatIds.slice(0, 2)) {
      await db.insert(sessions).values({ id: chatId, title: chatId, source: 'bot', status: 'active', createdAt: at, updatedAt: at } as typeof sessions.$inferInsert);
      await db.insert(botSessionLinks).values({
        id: chatId, botId: buddyOf(chatId), sessionId: chatId, role: 'channel', routeKey: `im:imessage:imsg_bot:g:${chatId}`, createdAt: at,
      });
    }
    const unregister = registerBotImChatSourceResolver(() => ({
      botId: () => 'imsg_bot', connected: () => true, companionBotId: () => 'buddy-a', companionBotIdForChat: buddyOf,
      known: async () => chatIds.map((chatId) => ({ chatId, name: null, avatarUrl: null, kind: 'group' as const })),
    }));
    try {
      const listed = groupsOf(await listImChatSettingsForUi('imessage', { connectionId: '0000000000c1' }));
      expect(listed.map((chat) => [chat.chatId, chat.members, chat.memberPermission])).toEqual([
        ['any;+;own', true, 'default'], ['any;+;delegated', true, 'default'], ['any;+;new', false, 'default'],
      ]);
    } finally {
      unregister();
    }
  });

  it('企微列表保留群和设置，仅展示群来源提供的名称', async () => {
    const chatId = 'wrk-group-1';
    await db.insert(sessions).values({
      id: 'wecom_task', title: '向机器人打招呼', source: 'wecom',
      imBotContextId: 'bot', imUserId: encodeWecomGroupLane(chatId), createdAt: 1, updatedAt: 1,
    } as typeof sessions.$inferInsert);
    writeImChatSettings('wecom', 'bot', chatId, { members: true }, '旧任务标题');
    registerImChatSource('wecom', { botId: () => 'bot', connected: () => true });
    expect(groupsOf(await listImChatSettingsForUi('wecom'))).toMatchObject([
      { chatId, name: null, members: true },
    ]);
  });

  it('飞书名单带回群头像(只收 https); 30 秒内复用名单, 点刷新才重新读', async () => {
    const im = fakeIm(async () => ({
      data: {
        items: [
          { chat_id: 'oc_a', name: '有头像', avatar: 'https://s1-imfile.feishucdn.com/static-resource/a' },
          { chat_id: 'oc_b', name: '坏地址', avatar: 'javascript:alert(1)' },
          { chat_id: 'oc_c', name: '明文', avatar: 'http://example.com/c.png' },
        ],
        has_more: false,
      },
    }));

    const list = await listImChatSettingsForUi('feishu');
    expect(groupsOf(list).map((g) => [g.chatId, g.avatarUrl])).toEqual([
      ['oc_a', 'https://s1-imfile.feishucdn.com/static-resource/a'],
      ['oc_b', null],
      ['oc_c', null],
    ]);
    const callApi = im.callApi;
    await listImChatSettingsForUi('feishu');
    expect(callApi).toHaveBeenCalledTimes(1);
    await listImChatSettingsForUi('feishu', { refresh: true });
    expect(callApi).toHaveBeenCalledTimes(2);
    const saved = await saveImChatSettings('feishu', 'oc_a', { permissionMode: 'plan' }, '有头像');
    expect(saved.avatarUrl).toBe('https://s1-imfile.feishucdn.com/static-resource/a');
  });

  it('项目只能按侧栏清单选; 清单外的标记不写入, 全部改回跟随后删除该群记录', async () => {
    const im = fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));

    await expect(
      saveImChatSettings('feishu', 'oc_g1', { projectToken: 'a'.repeat(24) }, '项目群'),
    ).rejects.toBeInstanceOf(ImChatSettingsError);

    const saved = await saveImChatSettings('feishu', 'oc_g1',
      { projectToken: projectToken(projectDir), permissionMode: 'plan' },
      '项目群',
    );
    expect(saved.project).toMatchObject({ name: 'project-a', available: true });
    expect(saved.permissionMode).toBe('plan');
    expect(groupsOf(await listImChatSettingsForUi('feishu'))[0]!.permissionMode).toBe('plan');

    const cleared = await saveImChatSettings('feishu', 'oc_g1', { projectToken: null, permissionMode: null }, null);
    expect(cleared).toMatchObject({ project: null, route: null, permissionMode: null, members: false });
    const file = JSON.parse(
      await fs.readFile(path.join(h.root, 'owners', 'owner-1', 'feishu-group-settings.json'), 'utf8'),
    );
    expect(file.bots).toEqual({});
  });

  it('存储文件损坏时拒绝保存且不覆盖原文件', async () => {
    const file = path.join(h.root, 'owners', 'owner-1', 'feishu-group-settings.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{not json');
    const im = fakeIm(async () => ({ data: { items: [] } }));

    await expect(saveImChatSettings('feishu', 'oc_g1', { permissionMode: 'bypassPermissions' }, null)).rejects.toThrow();
    expect(await fs.readFile(file, 'utf8')).toBe('{not json');
  });

  it('绑定的项目带上它在「项目与模型」里的模型与权限; 只解析被绑定的项目', async () => {
    const otherDir = path.join(h.root, 'project-b');
    h.projects = [
      { workingDir: projectDir, displayName: 'project-a', latestActivityMs: 2 },
      { workingDir: otherDir, displayName: 'project-b', latestActivityMs: 1 },
    ];
    const resolveProject = vi.fn(async () => ({
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      providerId: 'anthropic',
      agentDeviceId: null,
      fingerprint: 'fp',
    }));
    const syncProjectWorkspaces = vi.fn(async () => {});
    setImProjectPorts({
      projectWorkspaces: () => ({ chat: '', 'project-a': projectDir, 'project-b': otherDir }),
      syncProjectWorkspaces,
      projectPermissionMode: (alias) => (alias === 'project-a' ? null : 'auto'),
      projectFingerprint: (alias) => `fp:${alias}`,
      resolveProject,
      listProviders: async () => [],
    });
    const im = fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));

    const saved = await saveImChatSettings('feishu', 'oc_g1', { projectToken: projectToken(projectDir) }, '项目群');
    expect(saved.project?.config).toEqual({
      route: { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic', agentDeviceId: null, effort: 'xhigh' },
      permissionMode: 'bypassPermissions',
    });
    resolveProject.mockClear();
    const list = await listImChatSettingsForUi('feishu');
    expect(list.projects.map((p) => [p.name, p.permissionMode])).toEqual([
      ['project-a', 'bypassPermissions'],
      ['project-b', 'auto'],
    ]);
    expect(groupsOf(list)[0]!.project?.config?.route?.model).toBe('claude-opus-5-5');
    expect(resolveProject).toHaveBeenCalledTimes(1);
    expect(resolveProject).toHaveBeenCalledWith('project-a', [], { dryRun: true });
    expect(syncProjectWorkspaces).toHaveBeenCalled();

    resolveProject.mockClear();
    const summary = await listImChatSettingsForUi('feishu', { summary: true });
    expect(groupsOf(summary)[0]!.project).toMatchObject({ name: 'project-a', available: true, config: null });
    expect(resolveProject).not.toHaveBeenCalled();
    expect(im.callApi).toHaveBeenCalledTimes(1);
  });

  it('钉钉: 升级前用过的群保持群成员可提问, 整理后新群默认不勾; 飞书默认不勾', async () => {
    await db.insert(sessions).values({
      id: 'dingtalk_old',
      title: '钉钉群聊 · 老群',
      source: 'dingtalk',
      imBotContextId: 'ding1',
      imUserId: `g/${encodeURIComponent('cid-old')}`,
      createdAt: 1,
      updatedAt: 1,
    } as typeof sessions.$inferInsert);
    let known = [{ chatId: 'cid-old', name: '老群', avatarUrl: null, kind: 'group' as const }];
    registerImChatSource('dingtalk', { botId: () => 'ding1', connected: () => true, known: async () => known });

    const first = await listImChatSettingsForUi('dingtalk');
    expect(groupsOf(first).map((c) => [c.chatId, c.name, c.members])).toEqual([['cid-old', '老群', true]]);

    known = [...known, { chatId: 'cid-new', name: '新群', avatarUrl: null, kind: 'group' as const }];
    const second = await listImChatSettingsForUi('dingtalk');
    expect(groupsOf(second).map((c) => [c.chatId, c.members])).toEqual([['cid-old', true], ['cid-new', false]]);

    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    expect(groupsOf(await listImChatSettingsForUi('feishu'))[0]).toMatchObject({ chatId: 'oc_g1', members: false });
  });

  it('Telegram: 群成员也能提问就是群准入, 勾选即批准, 不另存', async () => {
    const approval = new Map<string, boolean>([['-100111', true], ['-100222', false]]);
    const set = vi.fn((chatId: string, on: boolean) => { approval.set(chatId, on); return true; });
    registerImChatSource('telegram', {
      botId: () => 'bot1',
      connected: () => true,
      known: async () => [
        { chatId: '-100111', name: '已批准', avatarUrl: null, kind: 'group' as const },
        { chatId: '-100222', name: '待批准', avatarUrl: null, kind: 'group' as const },
      ],
      members: { get: (chatId) => approval.get(chatId) === true, set },
    });

    const list = await listImChatSettingsForUi('telegram');
    expect(groupsOf(list).map((c) => [c.chatId, c.members])).toEqual([['-100111', true], ['-100222', false]]);

    expect(await saveImChatSettings('telegram', '-100222', { members: true }, '待批准')).toMatchObject({ members: true });
    expect(set).toHaveBeenCalledExactlyOnceWith('-100222', true, '待批准');
    const file = path.join(h.root, 'owners', 'owner-1', 'telegram-chat-settings.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).bots).toEqual({});
  });

  it('勾选群成员也能提问即保存; 暂停后「恢复」解除, 取消勾选清掉暂停', async () => {
    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    expect(await saveImChatSettings('feishu', 'oc_g1', { members: true }, '项目群')).toMatchObject({ members: true, membersPaused: false });
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { membersPaused: true }, null);
    expect(groupsOf(await listImChatSettingsForUi('feishu'))[0]).toMatchObject({ members: true, membersPaused: true });
    expect(await resumeImChatMembers('feishu', 'oc_g1', '项目群')).toMatchObject({ members: true, membersPaused: false });

    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { membersPaused: true }, null);
    expect(await saveImChatSettings('feishu', 'oc_g1', { members: false }, '项目群')).toMatchObject({ members: false, membersPaused: false });
  });

  it('按群保存连续提问上限: 默认 10, 改上限同时解除暂停, 开关成员提问不丢上限', async () => {
    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    expect(await saveImChatSettings('feishu', 'oc_g1', { members: true }, '项目群')).toMatchObject({ memberLimit: 10 });
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { membersPaused: true }, null);
    expect(await saveImChatSettings('feishu', 'oc_g1', { memberLimit: 50 }, '项目群'))
      .toMatchObject({ members: true, membersPaused: false, memberLimit: 50 });
    await saveImChatSettings('feishu', 'oc_g1', { members: false }, '项目群');
    await saveImChatSettings('feishu', 'oc_g1', { members: true }, '项目群');
    expect(groupsOf(await listImChatSettingsForUi('feishu'))[0]).toMatchObject({ members: true, memberLimit: 50 });
    await expect(saveImChatSettings('feishu', '@dm', { memberLimit: 50 }, null)).rejects.toThrow('IM_CHAT_SETTINGS_INVALID');
  });

  it.each([-1, 11, 1.5, '50', null])('拒绝不在可选范围内的连续提问上限 %s', (memberLimit) => {
    expect(() => parseImChatSettingsPatch({ memberLimit })).toThrow('IM_CHAT_SETTINGS_INVALID');
  });

  it('按群模型支持保存和回读插件引擎(acp)路由并拒绝非法 providerId', async () => {
    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    const acpRoute = {
      agentKind: 'acp' as const,
      model: 'gemini-3-pro',
      providerId: 'acp-plugin:cindy-antigravity:antigravity',
      agentDeviceId: null,
      effort: '' as const,
    };
    const saved = await saveImChatSettings('feishu', 'oc_g1', { route: acpRoute }, '项目群');
    expect(saved.route).toEqual(acpRoute);
    expect(imChatRouteOverride('feishu', 'cli_bot', encodeFeishuLaneUserId('oc_g1'))).toEqual(acpRoute);

    expect(() =>
      parseImChatSettingsPatch({
        route: { ...acpRoute, providerId: 'not-a-plugin-provider' },
      }),
    ).toThrow('IM_CHAT_SETTINGS_INVALID');
  });

  it('私聊固定在第一行, 可单独设模型与权限; 不影响群, 不能勾群成员, 访客档位不被放宽', async () => {
    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    const first = await listImChatSettingsForUi('feishu');
    expect(first.chats[0]).toMatchObject({ chatId: '@dm', kind: 'dm', name: null, route: null, members: false });

    const route = {
      agentKind: 'claude-code' as const,
      model: 'claude-opus-5-5',
      providerId: null,
      agentDeviceId: null,
      effort: 'high' as const,
    };
    const saved = await saveImChatSettings('feishu', '@dm', { route, permissionMode: 'plan' }, null);
    expect(saved).toMatchObject({ chatId: '@dm', kind: 'dm', route, permissionMode: 'plan' });
    expect(imChatRouteOverride('feishu', 'cli_bot', 'ou_owner')).toEqual(route);
    expect(imChatRouteOverride('feishu', 'cli_bot', encodeFeishuLaneUserId('oc_g1'))).toBeNull();
    await expect(saveImChatSettings('feishu', '@dm', { members: true }, null)).rejects.toThrow('IM_CHAT_SETTINGS_INVALID');

    const ns = (own: string | null) => withImChatOverrides('feishu', {
      permissionModeFor: () => own,
    } as never, () => false);
    expect(ns(null).permissionModeFor!('ou_owner', null, 'cli_bot')).toBe('plan');
    expect(ns('ask').permissionModeFor!('ou_guest', null, 'cli_bot')).toBe('ask');
  });

  it('私聊或群只改模型时, 新任务仍用项目的权限档', async () => {
    fakeIm(async () => ({ data: { items: [{ chat_id: 'oc_g1', name: '项目群' }], has_more: false } }));
    await listImChatSettingsForUi('feishu');
    const route = {
      agentKind: 'claude-code' as const,
      model: 'claude-opus-5-5',
      providerId: null,
      agentDeviceId: null,
      effort: 'high' as const,
    };
    await saveImChatSettings('feishu', '@dm', { route }, null);
    await saveImChatSettings('feishu', 'oc_g1', { route }, null);
    const ns = withImChatOverrides('feishu', { permissionModeFor: () => null } as never, () => false);
    expect(ns.permissionModeFor!('ou_owner', 'plan', 'cli_bot')).toBe('plan');
    expect(ns.permissionModeFor!(encodeFeishuLaneUserId('oc_g1'), 'plan', 'cli_bot')).toBe('plan');
    expect(ns.permissionModeFor!('ou_owner', null, 'cli_bot')).toBeNull();
  });
});
