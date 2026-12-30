import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { IMHost } from '@cindy/im';
import type { LiziMcpSessionContext, SessionPathAuthorizationRequest } from '@cindy/mcps';
import type { TelegramApiClient } from '../../../../packages/lizi-im/src/telegram/api.js';
import { TelegramIM } from '../../../../packages/lizi-im/src/telegram/index.js';
import { beginChannelToolScope, type ChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { createImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { bindImRuntimePorts, type ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import type { ImChannelAdapter } from '../../../desktop/src/main/im/shared/types.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { isSharedGuestTurnActive, markSharedGuestSteer } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import type { ProfileHold } from '../agent/profile-hold.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostImChannelCaller } from './im-channel-caller.js';
import { createHostImOutboundProvider, type HostOfficialImConnection } from './im-outbound.js';

const OWNER_CHAT = '111';
const OWNER_DM = `personal:telegram:999:dm:${OWNER_CHAT}`;
const OFFICIAL_DM = 'official:telegram:bind-1:dm:222';
const SESSION = { sessionId: 'task-1', sessionInstanceId: 'instance-1' };

type ToolBody = Record<string, unknown> & {
  ok?: boolean;
  errorCode?: string;
  targets?: Array<{ target_id: string }>;
  channels?: Array<{ channel: string; transport: string; available: boolean; reason?: string }>;
};

function fakeTelegram() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const state: { afterSend?: (count: number) => void; seq: number } = { seq: 0 };
  const sent = (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    state.seq += 1;
    state.afterSend?.(state.seq);
    return { message_id: state.seq, chat: { id: Number(OWNER_CHAT), type: 'private' }, date: 1 } as never;
  };
  const api: TelegramApiClient = {
    fileUrl: name => `https://fixture.invalid/${name}`,
    callForm: async method => sent(method, {}),
    call: async (method, params = {}, signal) => {
      if (method === 'getMe') return { id: 999, is_bot: true, first_name: 'Cindy', username: 'fixture_bot' } as never;
      if (method === 'getWebhookInfo') return { url: '' } as never;
      if (method === 'getUpdates') {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (method.startsWith('send')) return sent(method, params);
      return true as never;
    },
  };
  return { api, calls, state };
}

function telegramHost(root: string): IMHost {
  const secrets = new Map([['telegram-bot-token', '999:fixture'], ['telegram-owner-user-id', OWNER_CHAT]]);
  return {
    secrets: {
      isAvailable: () => true,
      read: key => secrets.get(key) ?? null,
      readResult: key => secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' },
      write: (key, value) => { secrets.set(key, value); return true; },
      remove: key => { secrets.delete(key); },
    },
    ipc: { throwIpcError: (_code, message) => { throw new Error(message); }, handle() {}, broadcast() {} },
    paths: { feishuMediaDir: root, telegramMediaDir: root },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
}

async function setup(context: TestContext) {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-im-outbound-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workingDir = path.join(root, 'work');
  await fs.mkdir(workingDir);
  configureHostOwner({ userDataDir: root, ownerId: 'im-outbound' });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: 'im-outbound', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, 'im-outbound');
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  opened.db.prepare(`INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, 'fixture', 'desktop', 'active', 1, 1)`)
    .run(SESSION.sessionId);

  t.after(bindImRuntimePorts({ readDefaults: () => IM_DEFAULT_SETTINGS, translate: (key: string) => key,
    sessionControl: { registerSwitchedSessionVendorOptionsResolver: () => () => {} } } as unknown as ImRuntimePorts));

  const telegram = fakeTelegram();
  const im = new TelegramIM(telegramHost(root), { apiFactory: () => telegram.api });
  const connected = new Promise<void>(resolve => { im.onStatusChange(status => { if (status.kind === 'connected') resolve(); }); });
  t.after(() => im.dispose());
  await im.init();
  await connected;
  const connect = () => {
    const orchestrator = createImOrchestrator({
      channel: 'telegram', im, output: { kind: 'chunked-text', im },
      config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'auto', effortOverrides: {} },
      ui: {}, processingEmoji: '', buildVendorOptions: () => ({ source: 'telegram' }),
      sessions: { source: 'telegram', sessionIdFor: () => 'im', defaultTitle: () => 'im', generatedTitlePrefix: 'im',
        workspaceKind: 'dialogue', ensureWorkingDir: () => workingDir },
    } as unknown as ImChannelAdapter);
    t.after(() => orchestrator.unregister());
    return orchestrator;
  };

  const host = { current: true, hold: null as ProfileHold | null, generation: 0, accountScoped: true, sharedTask: false,
    official: null as HostOfficialImConnection | null, officialRefused: false };
  const pathRequests: SessionPathAuthorizationRequest[] = [];
  const allowedPaths = new Set<string>();
  const caller = createHostImChannelCaller({
    current: () => host.current,
    profileHold: () => host.hold,
    holdGeneration: () => host.generation,
    getSession: id => id === SESSION.sessionId ? { instanceId: SESSION.sessionInstanceId } : undefined,
    getInputState: () => ({ boundary: 'b1', key: 'k1', ownerInput: true, groupInput: false }),
    isActiveInputAccountScoped: () => host.accountScoped,
    isSharedGuestTurnActive,
    isSessionSharedTaskActive: () => host.sharedTask,
    authorizePath: async request => {
      pathRequests.push(request);
      return allowedPaths.has(request.path) ? { allowed: true } : { allowed: false, reason: 'not granted' };
    },
  });
  const provider = createHostImOutboundProvider(caller, {
    officialConnection: () => {
      if (host.officialRefused) throw new Error('Official IM settings are not ready');
      return host.official;
    },
    slackBridge: () => null,
    peerInbox: () => null,
    outboundFetch: async () => { throw new Error('unexpected network request'); },
  });
  const sessionContext: LiziMcpSessionContext = { agentKind: 'claude-code', workingDir, ...SESSION };
  const { instance } = provider.toClaudeSdkConfig(sessionContext) as { instance: McpServer };
  const mcp = new Client({ name: 'im-outbound-fixture', version: '1' });
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  await Promise.all([instance.connect(serverWire), mcp.connect(clientWire)]);
  t.after(async () => { await mcp.close(); await instance.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolBody> => {
    const output = await mcp.callTool({ name, arguments: args });
    return JSON.parse((output.content as Array<{ text: string }>)[0]!.text) as ToolBody;
  };
  return { t, root, workingDir, telegram, im, connect, host, pathRequests, allowedPaths, provider, mcp, call };
}

function holdForDesktop(host: { hold: ProfileHold | null; generation: number }): void {
  host.hold = {} as ProfileHold;
  host.generation += 1;
}

const longText = Array.from({ length: 12 }, (_, i) => `${i} ${'x'.repeat(990)}`).join('\n\n');

test('the owner lists connected bots and sends through the bot Host already runs', async context => {
  const f = await setup(context);
  assert.equal(f.provider.isEnabled?.({} as LiziMcpSessionContext), true);
  assert.deepEqual((await f.mcp.listTools()).tools.map(tool => tool.name).sort(), [
    'delete_message', 'edit_message', 'list_targets', 'pin_message', 'read_messages',
    'send_file', 'send_message', 'send_poll', 'set_reaction',
  ]);
  const offline = await f.call('send_message', { target_id: OWNER_DM, text: 'offline' });
  assert.equal(offline.errorCode, 'BOT_NOT_CONNECTED', JSON.stringify(offline));
  assert.equal(f.telegram.calls.length, 0);

  const orchestrator = f.connect();
  const listed = await f.call('list_targets', { channel: 'telegram', transport: 'personal' });
  assert.deepEqual(listed.targets?.map(target => target.target_id), [OWNER_DM], JSON.stringify(listed));
  const sent = await f.call('send_message', { target_id: OWNER_DM, text: 'hello' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual(f.telegram.calls.map(entry => String(entry.params.chat_id)), [OWNER_CHAT]);

  orchestrator.unregister();
  assert.equal((await f.call('send_message', { target_id: OWNER_DM, text: 'after disconnect' })).errorCode, 'BOT_NOT_CONNECTED');
  assert.equal(f.telegram.calls.length, 1);
});

test('channels without a connection say so instead of failing the whole list', async context => {
  const f = await setup(context);
  for (const channel of ['telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'wechat']) {
    const listed = await f.call('list_targets', { channel, transport: 'personal' });
    assert.deepEqual(listed.targets, [], channel);
    assert.equal(listed.channels?.find(entry => entry.channel === channel)?.available, false, JSON.stringify(listed));
  }
  const slack = await f.call('list_targets', { channel: 'slack' });
  assert.deepEqual(slack.channels?.map(entry => [entry.channel, entry.transport, entry.available]), [['slack', 'official', false]]);
  const all = await f.call('list_targets');
  assert.equal(all.errorCode, undefined, JSON.stringify(all));
});

for (const [name, change] of [
  ['the desktop takes over the data', holdForDesktop],
  ['the desktop takes over and gives the data back', (host: Parameters<typeof holdForDesktop>[0]) => { holdForDesktop(host); host.hold = null; }],
  ['the account changes', (host: { current: boolean }) => { host.current = false; }],
] as const) {
  test(`a long message stops before its next part when ${name}`, async context => {
    const f = await setup(context);
    f.connect();
    f.telegram.state.afterSend = count => { if (count === 1) change(f.host as never); };
    const stopped = await f.call('send_message', { target_id: OWNER_DM, text: longText, format: 'plain' });
    assert.notEqual(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(f.telegram.calls.length, 1, JSON.stringify(f.telegram.calls.map(entry => entry.method)));
    f.telegram.state.afterSend = undefined;
    Object.assign(f.host, { current: true, hold: null });
    const whole = await f.call('send_message', { target_id: OWNER_DM, text: longText, format: 'plain' });
    assert.equal(whole.ok, true, JSON.stringify(whole));
    assert.ok(f.telegram.calls.length > 2);
  });
}

test('guests, group members and turns outside the account cannot list or send', async context => {
  const f = await setup(context);
  f.connect();
  const refused = async (label: string) => {
    for (const [tool, args] of [['list_targets', {}], ['send_message', { target_id: OWNER_DM, text: label }]] as const) {
      const result = await f.call(tool, args);
      assert.ok(result.errorCode, `${label} ${tool}: ${JSON.stringify(result)}`);
    }
    assert.deepEqual(f.telegram.calls, [], label);
  };
  const releaseGuest = markSharedGuestSteer({ id: SESSION.sessionId } as Parameters<typeof markSharedGuestSteer>[0]);
  try { await refused('shared task guest'); } finally { releaseGuest(); }
  const scope = { channel: 'telegram', botId: '999', laneUserId: 'g/-100', chatId: '-100', threadId: '', chatKind: 'group',
    requesterIsOwner: false, triggerMessageId: '5', companion: false } as unknown as ChannelToolScope;
  const releaseScope = beginChannelToolScope({ ...SESSION, scope });
  try { await refused('group member'); } finally { releaseScope(); }
  f.host.accountScoped = false;
  await refused('foreign input');
  f.host.accountScoped = true;
  f.host.sharedTask = true;
  await refused('any turn while the task is shared');
  f.host.sharedTask = false;
  assert.equal((await f.call('send_message', { target_id: OWNER_DM, text: 'owner again' })).ok, true);
});

test('files outside the task folder need the existing path grant', async context => {
  const f = await setup(context);
  f.connect();
  const inside = path.join(f.workingDir, 'inside.txt');
  const outside = path.join(f.root, 'outside.txt');
  await Promise.all([fs.writeFile(inside, 'inside'), fs.writeFile(outside, 'outside')]);
  const send = (file: string) => f.call('send_file', { target_id: OWNER_DM, path: file });
  assert.equal((await send(inside)).ok, true);
  assert.deepEqual(f.pathRequests, []);
  assert.equal((await send(outside)).errorCode, 'FILE_ACCESS_DENIED');
  assert.deepEqual(f.pathRequests.map(({ path: file, toolName, operation, sessionId }) => ({ file, toolName, operation, sessionId })),
    [{ file: outside, toolName: 'cindy_im.send_file', operation: 'read', sessionId: SESSION.sessionId }]);
  assert.equal(f.telegram.calls.length, 1);
  f.allowedPaths.add(outside);
  assert.equal((await send(outside)).ok, true);
  assert.equal(f.telegram.calls.length, 2);
});

test('official bots go through the connection Host already holds and stop with it', async context => {
  const f = await setup(context);
  const calls: Array<[string, string, Record<string, unknown>]> = [];
  let live = true;
  const lane = (provider: string, connected: boolean) => ({
    provider, enabled: connected, connected, bound: connected, serverSupportsOutbound: connected, serverSupportsOutboundV2: connected,
    bindings: connected ? [{ bindingId: 'bind-1', principalId: '222', principalName: 'Fixture', scopeId: null, scopeName: null }] : [],
  });
  f.host.official = {
    assertCurrent() { if (!live) throw new Error('connection retired'); },
    manager: {
      getOfficialImAvailability: () => ({
        telegram: lane('telegram', true), feishu: lane('feishu', false), discord: lane('discord', false),
      }) as ReturnType<HostOfficialImConnection['manager']['getOfficialImAvailability']>,
      callOfficialImTool: async (provider: string, tool: string, args: Record<string, unknown>) => {
        calls.push([provider, tool, args]);
        return { ok: true, result: tool === 'im.list_targets'
          ? { targets: [{ bindingId: 'bind-1', chatId: '222', kind: 'dm', name: 'Fixture' }] }
          : { deliveryState: 'sent', messageId: 'official-1', chatId: '222' } } as never;
      },
    },
  };
  const listed = await f.call('list_targets', { channel: 'telegram', transport: 'official' });
  assert.ok(listed.targets?.some(target => target.target_id === OFFICIAL_DM), JSON.stringify(listed));
  calls.length = 0;
  const sent = await f.call('send_message', { target_id: OFFICIAL_DM, text: 'official hello' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual(calls.map(([provider, tool, args]) => [provider, tool, args.chatId, args.text]),
    [['telegram', 'im.send_message', '222', 'official hello']]);
  f.connect();
  f.host.officialRefused = true;
  const all = await f.call('list_targets');
  assert.deepEqual(all.targets?.map(target => target.target_id), [OWNER_DM], JSON.stringify(all));
  assert.notEqual((await f.call('send_message', { target_id: OFFICIAL_DM, text: 'not ready' })).ok, true);
  f.host.officialRefused = false;
  live = false;
  assert.notEqual((await f.call('send_message', { target_id: OFFICIAL_DM, text: 'late' })).ok, true);
  f.host.official = null;
  assert.notEqual((await f.call('send_message', { target_id: OFFICIAL_DM, text: 'no connection' })).ok, true);
  assert.equal(calls.length, 1);
});
