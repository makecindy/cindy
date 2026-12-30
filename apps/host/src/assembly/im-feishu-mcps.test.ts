import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FeishuIM } from '@cindy/im';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import {
  beginChannelToolScope,
  resetChannelToolScopeForTests,
  type FeishuToolScope,
  type FeishuToolTransport,
} from '../../../desktop/src/main/im/shared/channelToolScope.js';
import {
  beginGroupHistoryAccess,
  resetGroupHistoryAccessForTests,
} from '../../../desktop/src/main/im/shared/groupHistoryAccess.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { ProfileHold } from '../agent/profile-hold.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { connectProvider, createHarness, type CallerHarnessOptions } from '../test-support/im-channel-mcp-harness.js';
import { createHostImChannelCaller } from './im-channel-caller.js';
import { createHostFeishuMcpProviders, type HostFeishuMcpPorts } from './im-feishu-mcps.js';

const HOLD = { holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold;

interface FakeFeishu {
  im: FeishuToolTransport & FeishuIM;
  calls: Array<{ method: string; args: unknown[] }>;
  during(method: string, run: () => void): void;
}

function createFakeFeishu(name: string, ownerOpenId = 'ou_owner'): FakeFeishu {
  const calls: FakeFeishu['calls'] = [];
  const hooks = new Map<string, () => void>();
  const record = <T>(method: string, value: T) => async (...args: unknown[]) => {
    calls.push({ method, args });
    hooks.get(method)?.();
    return value;
  };
  return {
    calls,
    during: (method, run) => { hooks.set(method, run); },
    im: {
      getService: () => 'feishu',
      getBotAppId: () => `cli_${name}`,
      getOwnerOpenId: () => ownerOpenId,
      getStatus: () => ({ kind: 'connected', appId: `cli_${name}` }),
      sendText: record('sendText', { messageId: 'om_text' }),
      sendMarkdownText: record('sendMarkdownText', { messageId: 'om_markdown' }),
      replyText: record('replyText', { messageId: 'om_reply' }),
      replyMarkdownText: record('replyMarkdownText', { messageId: 'om_reply_md' }),
      sendFile: record('sendFile', { ok: true, messageId: 'om_file' }),
      reactToMessage: record('reactToMessage', 'reaction-1'),
      removeMessageReaction: record('removeMessageReaction', undefined),
      getChatInfo: record('getChatInfo', { name: 'Fixture group' }),
      listChatMembers: record('listChatMembers', { items: [], memberTotal: 0, nextPageToken: null }),
      getMessage: record('getMessage', { message_id: 'om_trigger', chat_id: 'oc_group' }),
      pinMessage: record('pinMessage', undefined),
      unpinMessage: record('unpinMessage', undefined),
      recallMessage: record('recallMessage', undefined),
      callApi: record('callApi', { code: 0, data: { ok: true } }),
      sendNotification: record('sendNotification', { messageId: 'om_notice', chatId: 'oc_owner' }),
    } as unknown as FakeFeishu['im'],
  };
}

function laneScope(im: FeishuToolTransport, patch: Partial<FeishuToolScope> = {}): FeishuToolScope {
  return {
    channel: 'feishu', im, botId: 'cli_personal', laneUserId: 'g/oc_group', chatId: 'oc_group', threadId: '',
    chatKind: 'group', requesterIsOwner: true, triggerMessageId: 'om_trigger', companion: false, ...patch,
  };
}

const beginLane = (scope: FeishuToolScope) =>
  beginChannelToolScope({ sessionId: 'sess-1', sessionInstanceId: 'inst-1', scope });

async function setup(t: TestContext, options: CallerHarnessOptions = {}, ports: Partial<HostFeishuMcpPorts> = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-feishu-mcp-')));
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  await Promise.all([fs.mkdir(workDir), fs.mkdir(outsideDir)]);
  t.after(async () => {
    resetChannelToolScopeForTests();
    resetGroupHistoryAccessForTests();
    await fs.rm(root, { recursive: true, force: true });
  });
  const h = createHarness({ workingDir: workDir, ...options });
  const [bot, history] = createHostFeishuMcpProviders({
    caller: createHostImChannelCaller(h.ports),
    interactiveCard: async () => { throw new Error('unexpected card'); },
    personalIm: () => null,
    companionIm: () => null,
    isAttached: () => true,
    getPluginRegistry: h.pluginRegistry,
    ...ports,
  });
  const connect = async (provider: typeof bot, context = h.context) => {
    const connection = await connectProvider(provider, context);
    t.after(connection.close);
    return connection;
  };
  return { h, root, workDir, outsideDir, bot, history, connect };
}

async function openDatabase(t: TestContext, root: string, sessionIds: string[] = []) {
  const layout = hostRuntimeLayout();
  const profile = path.join(root, 'profile');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-1' });
  await fs.mkdir(ownerScopedPath(profile, 'owner-1'), { recursive: true, mode: 0o700 });
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: 'owner-1', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner-1');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); configureHostOwner({ userDataDir: profile, ownerId: null }); });
  for (const id of sessionIds) opened.db.prepare("INSERT INTO sessions (id, source, created_at, updated_at) VALUES (?, 'desktop', 1, 1)").run(id);
  return opened.db;
}

test('a group member can answer in the current chat and send only files from the task folder', async context => {
  const t = lifoCleanup(context);
  const { h, workDir, outsideDir, bot, connect } = await setup(t);
  const feishu = createFakeFeishu('personal');
  const inside = path.join(workDir, 'note.txt');
  const outside = path.join(outsideDir, 'secret.txt');
  const link = path.join(workDir, 'link.txt');
  await fs.writeFile(inside, 'note');
  await fs.writeFile(outside, 'secret');
  await fs.symlink(outside, link);
  const tools = await connect(bot);
  t.after(beginLane(laneScope(feishu.im, { requesterIsOwner: false })));

  assert.equal((await tools.callTool('send_text', { text: 'hi', reply_to_message_id: 'om_trigger' })).body.messageId, 'om_reply');
  assert.equal((await tools.callTool('set_reaction', { emoji_type: 'DONE' })).body.reactionId, 'reaction-1');
  assert.equal((await tools.callTool('call_api', { method: 'GET', path: '/open-apis/im/v1/chats/oc_group' })).isError, false);
  assert.equal((await tools.callTool('send_file', { path: inside })).body.messageId, 'om_file');
  assert.equal((await tools.callTool('pin_message')).body.errorCode, 'PERMISSION_DENIED');
  assert.equal((await tools.callTool('send_file', { path: link })).body.errorCode, 'PERMISSION_DENIED');

  const viaUserTool = await tools.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: outside } });
  assert.equal(viaUserTool.body.error, 'FILE_ACCESS_DENIED');
  assert.equal((await tools.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'only here' } })).isError, false);

  const files = feishu.calls.filter(call => call.method === 'sendFile');
  const stat = await fs.stat(inside, { bigint: true });
  assert.equal(files.length, 1);
  assert.equal(files[0].args[0], 'g/oc_group');
  assert.deepEqual((files[0].args[3] as { expectedFileIdentity: unknown }).expectedFileIdentity,
    { realPath: inside, dev: stat.dev, ino: stat.ino });
  assert.deepEqual(feishu.calls.find(call => call.method === 'sendMarkdownText')?.args, ['g/oc_group', 'only here']);
  assert.deepEqual(h.authorizePathCalls, []);
});

test('the bound user needs approval for files outside the task folder and remote tasks cannot send local files', async context => {
  const t = lifoCleanup(context);
  const { h, workDir, outsideDir, bot, connect } = await setup(t);
  const feishu = createFakeFeishu('personal');
  const outside = path.join(outsideDir, 'chart.png');
  const sameNameHere = path.join(workDir, 'chart.png');
  await fs.writeFile(outside, 'png');
  await fs.writeFile(sameNameHere, 'png');
  const tools = await connect(bot);
  const release = beginLane(laneScope(feishu.im));
  t.after(release);

  h.setAuthorizePathDecision({ allowed: false });
  assert.equal((await tools.callTool('send_file', { path: outside })).body.errorCode, 'FILE_ACCESS_DENIED');
  h.setAuthorizePathDecision({ allowed: true });
  assert.equal((await tools.callTool('send_file', { path: outside })).isError, false);
  h.setAuthorizePathDecision({ allowed: true, onAuthorize: () => { h.rotateDb(); } });
  assert.equal((await tools.callTool('send_file', { path: outside })).isError, true);
  assert.equal(feishu.calls.filter(call => call.method === 'sendFile').length, 1);
  assert.deepEqual(h.authorizePathCalls.map(({ toolName, operation }) => ({ toolName, operation })),
    Array.from({ length: 3 }, () => ({ toolName: 'cindy_feishu_bot.send_file', operation: 'read' })));

  const remote = await connect(bot, { ...h.context, remoteHostId: 'remote-1' });
  h.setAuthorizePathDecision({ allowed: true });
  for (const file of [outside, sameNameHere]) {
    assert.equal((await remote.callTool('send_file', { path: file })).body.errorCode, 'FILE_ACCESS_DENIED');
  }
  assert.equal(feishu.calls.filter(call => call.method === 'sendFile').length, 1);
});

test('guests, Desktop taking over, an account change and the end of the turn all stop the tools', async context => {
  const t = lifoCleanup(context);
  const { h, bot, connect } = await setup(t);
  const feishu = createFakeFeishu('personal');
  const tools = await connect(bot);
  const release = beginLane(laneScope(feishu.im));
  const send = () => tools.callTool('send_text', { text: 'late' });

  h.setSharedGuest(true);
  assert.equal((await send()).raw, 'PERMISSION_DENIED');
  h.setSharedGuest(false);
  h.setHold(HOLD);
  assert.equal((await send()).raw, 'HOST_HOLD');
  h.setHold(null);
  assert.equal(feishu.calls.length > 0, false);

  feishu.during('getChatInfo', () => { h.setOwnerScope('owner-2:gen-1'); });
  const chat = await tools.callTool('get_chat');
  assert.equal(chat.body.errorCode, 'CALLER_CHANGED');
  assert.doesNotMatch(chat.raw, /Fixture group/);

  release();
  assert.equal((await send()).body.errorCode, 'NO_ACTIVE_FEISHU_SCOPE');
  assert.equal(feishu.calls.some(call => call.method === 'sendText'), false);
});

test('a desktop task reaches the bound user and a companion only uses its own bot', async context => {
  const t = lifoCleanup(context);
  const personal = createFakeFeishu('personal');
  const buddy = createFakeFeishu('buddy');
  let companion: FeishuIM | null = buddy.im;
  let attached = true;
  const { h, root, workDir, bot, connect } = await setup(t, {}, {
    personalIm: () => personal.im,
    companionIm: id => id === 'buddy' ? companion : null,
    isAttached: () => attached,
  });
  const db = await openDatabase(t, root, ['sess-1']);
  const tools = await connect(bot);
  const notify = () => tools.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'done' } });

  assert.equal((await notify()).isError, false);
  assert.deepEqual(personal.calls.map(call => [call.method, call.args[0]]),
    [['sendNotification', 'ou_owner']]);
  assert.deepEqual(buddy.calls.map(call => call.method), []);

  h.setAccountScoped(false);
  assert.equal((await notify()).isError, true);
  h.setAccountScoped(true);
  attached = false;
  assert.equal((await notify()).isError, true);
  attached = true;
  assert.equal(personal.calls.length, 1);

  const report = path.join(workDir, 'report.txt');
  await fs.writeFile(report, 'report');
  const refusals: unknown[] = [];
  personal.during('sendFile', () => {
    const { assertCurrent } = personal.calls.at(-1)!.args[3] as { assertCurrent(): void };
    assertCurrent();
    h.setAccountScoped(false);
    try { assertCurrent(); } catch (error) { refusals.push((error as { code?: string }).code); }
    h.setAccountScoped(true);
  });
  assert.equal((await tools.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: report } })).isError, false);
  assert.deepEqual(refusals, ['PERMISSION_DENIED']);
  assert.equal(personal.calls.length, 2);

  db.prepare("UPDATE sessions SET source = 'bot' WHERE id = 'sess-1'").run();
  db.prepare("INSERT INTO bot_profiles (id, display_name, status, created_at, updated_at) VALUES ('buddy', 'Buddy', 'active', 1, 1)").run();
  db.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('link-1', 'buddy', 'sess-1', 'canonical', 1)").run();
  h.setSessionRow({ source: 'bot', status: 'active', botId: 'buddy', botRole: 'canonical', botRouteKey: null, botArchivedAt: null, botStatus: 'active' });
  assert.equal((await notify()).isError, false);
  assert.deepEqual(buddy.calls.map(call => call.method), ['sendMarkdownText']);
  companion = null;
  assert.equal((await notify()).isError, true);
  assert.equal(personal.calls.length, 2);
});

test('a task started before Feishu connects still has the tool, and it says there is no one to write to', async context => {
  const t = lifoCleanup(context);
  const { root, bot, h, connect } = await setup(t);
  assert.equal(bot.isEnabled?.(h.context), true);
  await openDatabase(t, root, ['sess-1']);
  const tools = await connect(bot);
  const reply = await tools.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'anyone' } });
  assert.equal(reply.body.errorCode, 'NO_CHAT_CONTEXT');
});

test('past messages stay in the current group and stop for guests and after Desktop takes over', async context => {
  const t = lifoCleanup(context);
  const { h, root, history, connect } = await setup(t);
  const db = await openDatabase(t, root);
  const insert = db.prepare(`INSERT INTO hook_group_messages
    (provider, chat_id, thread_id, message_id, author, text, sent_at, created_at) VALUES ('feishu-personal:cli', ?, '', ?, 'Ann', ?, 1, 1)`);
  insert.run('oc_group', 'om_1', 'launch plan for this group');
  insert.run('oc_other', 'om_2', 'launch plan for another group');
  const tools = await connect(history);
  const lane = { provider: 'feishu-personal:cli', chatId: 'oc_group', threadId: '' };
  const search = (args: Record<string, unknown> = {}) => tools.callTool('search', { query: 'launch', ...args });
  assert.equal((await search()).body.errorCode, 'NO_ACTIVE_IM_SCOPE');
  t.after(beginGroupHistoryAccess({
    sessionId: 'sess-1', sessionInstanceId: 'inst-1', scope: { access: 'lane', provider: lane.provider, lane },
  }));

  const found = await search();
  assert.match(found.raw, /launch.* plan for this group/);
  assert.doesNotMatch(found.raw, /another group/);
  assert.match((await search({ lane: { ...lane, chatId: 'oc_other' } })).raw, /PERMISSION_DENIED/);
  h.setSharedTaskActive(true);
  assert.equal((await search()).body.errorCode, 'PERMISSION_DENIED');
  h.setSharedTaskActive(false);
  h.setHold(HOLD);
  assert.equal((await search()).body.errorCode, 'PERMISSION_DENIED');
});
