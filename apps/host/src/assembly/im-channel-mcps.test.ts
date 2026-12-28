import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DiscordIM, type DiscordIMOptions, type IMHost } from '@cindy/im';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import {
  beginChannelToolScope,
  beginTelegramReplyMediaScope,
  resetChannelToolScopeForTests,
  type TelegramToolScope,
  type TelegramToolTransport,
} from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { createImOutboundCallerAuthorizer } from '../../../desktop/src/main/mcp-integrations/imOutboundMcpServer.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { PluginRegistry } from '../../../desktop/src/main/maker-host/plugins/plugin-registry.js';
import type { ProfileHold } from '../agent/profile-hold.js';
import { bindHostProfileServices } from '../agent/profile-services.js';
import {
  createHostImChannelCaller,
  HostImCallerError,
  type HostImCallerPorts,
  type HostImInputState,
  type HostImSessionRow,
} from './im-channel-caller.js';
import {
  createHostImChannelMcpProviders,
  type HostWechatImLike,
} from './im-channel-mcps.js';

function createFakePluginRegistry(disabledIds: ReadonlySet<string> = new Set()): PluginRegistry {
  return {
    getPlugins: () => [
      { id: 'wechat', name: 'Personal WeChat', description: 'Send proactive messages to known personal WeChat contacts' },
    ],
    isEnabled: (id: string) => !disabledIds.has(id),
  } as unknown as PluginRegistry;
}

interface CallerHarnessOptions {
  row?: HostImSessionRow | null;
  workingDir?: string;
  remoteHostId?: string;
  vendorOptions?: Record<string, unknown>;
  authorizePath?: HostImCallerPorts['authorizePath'];
  disabledPlugins?: ReadonlySet<string>;
}

function createHarness(options: CallerHarnessOptions = {}) {
  let hostCurrent = true;
  let boundaryPending = false;
  let ownerScope = 'owner-1:gen-1';
  let hold: ProfileHold | null = null;
  let holdGen = 1;
  let dbSnapshot: CurrentDbClientSnapshot | null = {
    client: {} as DbClient,
    clientEpoch: 1,
    userId: 'owner-1',
  } as unknown as CurrentDbClientSnapshot;
  let sessionInstanceId = 'inst-1';
  let inputState: HostImInputState = {
    boundary: 'b-1',
    key: 'k-1',
    ownerInput: true,
    accountScoped: true,
    groupInput: false,
  };
  let accountScoped = true;
  let sharedGuest = false;
  let sharedTaskActive = false;
  let sessionRow: HostImSessionRow | null = options.row === undefined
    ? {
        source: 'desktop',
        status: 'active',
        botId: null,
        botRole: null,
        botRouteKey: null,
        botArchivedAt: null,
        botStatus: null,
      }
    : options.row;

  const authorizePathCalls: Array<{ path: string; toolName: string; operation: string }> = [];
  let authorizePathDecision: { allowed: boolean; isCurrent?: () => boolean; onAuthorize?: () => void | Promise<void> } = { allowed: true };

  const context: LiziMcpSessionContext = {
    agentKind: 'claude-code',
    workingDir: options.workingDir ?? os.tmpdir(),
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    ...(options.remoteHostId ? { remoteHostId: options.remoteHostId } : {}),
    ...(options.vendorOptions ? { vendorOptions: options.vendorOptions } : {}),
  };

  const ports: HostImCallerPorts = {
    current: () => hostCurrent,
    profileHold: () => hold,
    holdGeneration: () => holdGen,
    getSession: (id) => (id === 'sess-1' ? { instanceId: sessionInstanceId } : undefined),
    getInputState: () => ({ ...inputState }),
    isActiveInputAccountScoped: () => accountScoped,
    isSharedGuestTurnActive: () => sharedGuest,
    isSessionSharedTaskActive: () => sharedTaskActive,
    getDb: () => dbSnapshot,
    getActiveOwnerScopeKey: () => ownerScope,
    isBoundaryPending: () => boundaryPending,
    loadSessionRow: async () => sessionRow,
    authorizePath: options.authorizePath ?? (async (req) => {
      authorizePathCalls.push({ path: req.path, toolName: req.toolName, operation: req.operation });
      await authorizePathDecision.onAuthorize?.();
      return authorizePathDecision.allowed
        ? { allowed: true, isCurrent: authorizePathDecision.isCurrent }
        : { allowed: false, reason: 'denied-by-fixture' };
    }),
  };

  return {
    ports,
    context,
    authorizePathCalls,
    setHostCurrent: (v: boolean) => { hostCurrent = v; },
    setBoundaryPending: (v: boolean) => { boundaryPending = v; },
    setOwnerScope: (v: string) => { ownerScope = v; },
    setHold: (v: ProfileHold | null) => { hold = v; if (v) holdGen += 1; },
    bumpHoldGen: () => { holdGen += 1; },
    rotateDb: () => {
      dbSnapshot = { client: {} as DbClient, clientEpoch: 2, userId: 'owner-1' } as unknown as CurrentDbClientSnapshot;
    },
    setSessionInstanceId: (v: string) => { sessionInstanceId = v; },
    setInputState: (patch: Partial<HostImInputState>) => { inputState = { ...inputState, ...patch }; },
    setAccountScoped: (v: boolean) => { accountScoped = v; },
    setSharedGuest: (v: boolean) => { sharedGuest = v; },
    setSharedTaskActive: (v: boolean) => { sharedTaskActive = v; },
    setSessionRow: (v: HostImSessionRow | null) => { sessionRow = v; },
    setAuthorizePathDecision: (v: { allowed: boolean; isCurrent?: () => boolean; onAuthorize?: () => void | Promise<void> }) => {
      authorizePathDecision = v;
    },
    pluginRegistry: () => createFakePluginRegistry(options.disabledPlugins),
  };
}

async function connectProvider(provider: LiziMcpProvider, ctx: LiziMcpSessionContext) {
  const sdk = provider.toClaudeSdkConfig(ctx) as { type: 'sdk'; instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
  const client = new Client({ name: 'im-channel-test', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([sdk.instance.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    listTools: async () => (await client.listTools()).tools.map((tool) => tool.name),
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      const output = await client.callTool({ name, arguments: args });
      const raw = (output.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}';
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { raw };
      }
      return { isError: output.isError === true, body, raw };
    },
    close: async () => {
      await client.close();
      await sdk.instance.close();
    },
  };
}

function createFakeTelegramTransport(hooks: {
  beforeCall?: (method: string) => void;
  beforeSendMedia?: () => void;
  beforeDownload?: () => void;
} = {}): TelegramToolTransport & {
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  echoes: Array<{ userId: string; text: string }>;
  mediaCalls: Array<{
    userId: string;
    absPath?: string;
    expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
  }>;
  downloads: Array<{ fileId: string; destDir: string }>;
} {
  let seq = 50;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const echoes: Array<{ userId: string; text: string }> = [];
  const mediaCalls: Array<{
    userId: string;
    absPath?: string;
    expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
  }> = [];
  const downloads: Array<{ fileId: string; destDir: string }> = [];
  return {
    calls,
    echoes,
    mediaCalls,
    downloads,
    getBotApi: () => ({
      async call(method: string, params: Record<string, unknown> = {}) {
        hooks.beforeCall?.(method);
        calls.push({ method, params });
        if (method === 'getChat') return { id: Number(params.chat_id), type: 'supergroup', title: 'TestGroup' } as never;
        if (method === 'getChatMemberCount') return 5 as never;
        if (method === 'getChatAdministrators') return [] as never;
        if (/^(send|copy|forward)/.test(method)) {
          seq += 1;
          return { message_id: seq, chat: { id: Number(params.chat_id), type: 'supergroup' }, date: 1 } as never;
        }
        return true as never;
      },
      async callForm() { throw new Error('unexpected'); },
      fileUrl: (p: string) => `https://fixture.invalid/${p}`,
    }),
    getBotId: () => '999',
    getBotUsername: () => 'fixture_tg_bot',
    resolveSendTarget: (userId: string) => {
      if (!userId.startsWith('g/')) return { chat_id: userId };
      const [chatId, threadId] = userId.slice(2).split('/');
      return threadId ? { chat_id: chatId, message_thread_id: Number(threadId) } : { chat_id: chatId };
    },
    recordOutboundEcho: (userId, text) => { echoes.push({ userId, text }); },
    sendMedia: async (userId, input) => {
      hooks.beforeSendMedia?.();
      input.assertCurrent?.();
      mediaCalls.push({
        userId,
        absPath: input.absPath,
        expectedFileIdentity: input.expectedFileIdentity,
      });
      return { messageId: '-100|88' };
    },
    downloadFile: async (fileId, destDir, fileName, opts) => {
      hooks.beforeDownload?.();
      opts?.assertCurrent?.();
      downloads.push({ fileId, destDir });
      await fs.mkdir(destDir, { recursive: true });
      const absPath = path.join(destDir, fileName ?? 'doc.txt');
      opts?.assertCurrent?.();
      await fs.writeFile(absPath, 'downloaded');
      return { absPath, fileName: path.basename(absPath), size: 10 };
    },
  };
}

async function createFakeDiscordIm(hooks: { afterChannelFetch?: () => void } = {}) {
  const secrets = new Map([
    ['discord-bot-token', 'fake-token-not-real'],
    ['discord-owner-user-id', '1'],
    ['discord-bot-lifecycle-announcement', 'false'],
  ]);
  const restCalls: Array<{ method: string; args: unknown[] }> = [];
  const sentFiles: Array<{ name: string; bytes: Buffer }> = [];
  const rest = {
    get: async (...args: unknown[]) => { restCalls.push({ method: 'get', args }); return []; },
    post: async (...args: unknown[]) => { restCalls.push({ method: 'post', args }); return { id: '90' }; },
    put: async (...args: unknown[]) => { restCalls.push({ method: 'put', args }); },
    delete: async (...args: unknown[]) => { restCalls.push({ method: 'delete', args }); },
    patch: async (...args: unknown[]) => { restCalls.push({ method: 'patch', args }); return { id: '90' }; },
  };
  const channel = {
    id: '30',
    guildId: '10',
    parentId: '20',
    parent: { id: '20', guildId: '10', type: 0 },
    type: 11,
    name: 'thread',
    isTextBased: () => true,
    isSendable: () => true,
    messages: {},
    permissionsFor: () => ({ has: () => true }),
    send: async (payload: { files?: Array<{ attachment: Buffer; name: string }> }) => {
      for (const f of payload.files ?? []) sentFiles.push({ name: f.name, bytes: f.attachment });
      return { id: '91' };
    },
  };
  const sdk = {
    user: { id: '2' },
    rest,
    channels: {
      fetch: async () => {
        hooks.afterChannelFetch?.();
        return channel;
      },
      cache: new Map([['30', channel]]),
    },
  };
  const host: IMHost = {
    secrets: {
      read: (k) => secrets.get(k) ?? null,
      write: (k, v) => { secrets.set(k, v); return true; },
      remove: (k) => { secrets.delete(k); },
      isAvailable: () => true,
    },
    ipc: { handle() {}, broadcast() {}, throwIpcError() { throw new Error('invalid'); } },
    paths: { feishuMediaDir: os.tmpdir() },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  type GatewayFactory = NonNullable<DiscordIMOptions['gatewayFactory']>;
  const im = new DiscordIM(host, {
    gatewayFactory: (ev: Parameters<GatewayFactory>[0]) => ({
      appId: '2',
      botTag: 'fake',
      client: sdk,
      connect: async () => ev.onStatus({ kind: 'connected', appId: 'fake' }),
      destroy: async () => {},
    }) as unknown as ReturnType<GatewayFactory>,
    channelAccess: { read: () => ({ channels: [{ guildId: '10', channelId: '20', allowMembers: true }] }) },
  });
  await im.init();
  return { im, restCalls, sentFiles };
}

test('shared im-channel-caller enforces owner, guest, hold, account-switch, path-auth, and D9 outbound adapter ports', async (t) => {
  t.after(() => resetChannelToolScopeForTests());
  const h = createHarness();
  const caller = createHostImChannelCaller(h.ports);

  const personal = await caller.authorizePersonalCapability(h.context, 'discordPersonal');
  assert.equal(personal.row.source, 'desktop');
  personal.assertCurrent();

  h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  assert.throws(() => personal.assertCurrent(), (err: unknown) => err instanceof HostImCallerError && err.code === 'HOST_HOLD');
  await assert.rejects(() => caller.authorizePersonalCapability(h.context, 'discordPersonal'), /held for Desktop/);
  h.setHold(null);

  assert.throws(() => personal.assertCurrent(), (err: unknown) => err instanceof HostImCallerError && err.code === 'CALLER_CHANGED');

  const fresh = await caller.authorizePersonalCapability(h.context, 'outboundIm');
  h.setOwnerScope('owner-2:gen-2');
  assert.throws(() => fresh.assertCurrent(), (err: unknown) => err instanceof HostImCallerError && err.code === 'CALLER_CHANGED');
  h.setOwnerScope('owner-1:gen-1');

  const isDenied = (err: unknown) => err instanceof HostImCallerError && err.code === 'PERMISSION_DENIED';
  h.setSharedGuest(true);
  await assert.rejects(() => caller.authorizePersonalCapability(h.context, 'discordPersonal'), isDenied);
  h.setSharedGuest(false);

  h.setSharedTaskActive(true);
  await assert.rejects(() => caller.authorizePersonalCapability(h.context, 'outboundIm'), isDenied);
  h.setSharedTaskActive(false);

  h.setSessionRow({ source: 'x', status: 'active', botId: null, botRole: null, botRouteKey: null, botArchivedAt: null, botStatus: null });
  await assert.rejects(() => caller.authorizePersonalCapability(h.context, 'outboundIm'), isDenied);

  h.setSessionRow({ source: 'bot', status: 'active', botId: 'bot-1', botRole: 'canonical', botRouteKey: null, botArchivedAt: null, botStatus: 'deleted' });
  await assert.rejects(() => caller.authorizePersonalCapability(h.context, 'outboundIm'), isDenied);
  h.setSessionRow({ source: 'desktop', status: 'active', botId: null, botRole: null, botRouteKey: null, botArchivedAt: null, botStatus: null });

  assert.equal(await caller.authorizeSessionPath({ ...h.context, remoteHostId: 'ssh-1' }, '/tmp/a', 'test.send'), false);
  h.setSharedGuest(true);
  assert.equal(await caller.authorizeSessionPath(h.context, '/tmp/a', 'test.send'), false);
  h.setSharedGuest(false);

  h.setAuthorizePathDecision({
    allowed: true,
    onAuthorize: () => {
      h.setInputState({ boundary: 'b-2', key: 'k-2' });
    },
  });
  assert.equal(await caller.authorizeSessionPath(h.context, '/tmp/a', 'test.send'), false);
  h.setInputState({ boundary: 'b-1', key: 'k-1' });
  h.setAuthorizePathDecision({ allowed: true });

  const releaseGuestScope = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'wechat',
      botId: 'wx-1',
      laneUserId: 'guest-peer',
      chatId: 'guest-peer',
      chatKind: 'direct',
      requesterIsOwner: false,
      companion: true,
    },
  });
  assert.equal(await caller.authorizeSessionPath(h.context, '/tmp/a', 'test.send'), false);
  releaseGuestScope();

  const outboundAuth = createImOutboundCallerAuthorizer(caller.createImOutboundAuthorizerDeps());
  const authorized = await outboundAuth(h.context);
  assert.equal(authorized.scope, 'full');
  authorized.assertCurrent();
  h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  assert.throws(() => authorized.assertCurrent(), /boundary changed/i);
  h.setHold(null);
});

test('cindy_wechat on Host enforces channel scope, guest denial, outside-workdir image path authorization, file identity pinning, and mid-flight hold/account stop', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-wechat-mcp-'));
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(workDir);
  await fs.mkdir(outsideDir);
  const insideDoc = path.join(workDir, 'note.txt');
  const outsideDoc = path.join(outsideDir, 'secret.txt');
  const outsidePng = path.join(outsideDir, 'chart.png');
  const replacementPng = path.join(outsideDir, 'replacement.png');
  await fs.writeFile(insideDoc, 'ok');
  await fs.writeFile(outsideDoc, 'nope');
  await fs.writeFile(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await fs.writeFile(replacementPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]));

  t.after(async () => {
    resetChannelToolScopeForTests();
    await fs.rm(root, { recursive: true, force: true });
  });

  const sentTexts: Array<{ peerId: string; text: string }> = [];
  const sentFiles: Array<{
    peerId: string;
    absPath: string;
    expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
  }> = [];
  let beforeWechatSend: (() => void) | null = null;
  let afterWechatSend: (() => void) | null = null;
  const fakeWechat: HostWechatImLike = {
    getActivePeerIdForSession: (id) => (id === 'sess-1' ? 'peer-active' : null),
    getMostRecentPeerId: async () => 'peer-recent',
    sendText: async (peerId, text, opts) => {
      beforeWechatSend?.();
      opts?.assertCurrent?.();
      sentTexts.push({ peerId, text });
      afterWechatSend?.();
      return { messageId: 'wx-msg-1' };
    },
    sendFile: async (peerId, absPath, _displayName, opts) => {
      beforeWechatSend?.();
      opts?.assertCurrent?.();
      if (opts?.expectedFileIdentity) {
        const liveStat = await fs.stat(absPath, { bigint: true });
        if (
          liveStat.dev !== opts.expectedFileIdentity.dev
          || liveStat.ino !== opts.expectedFileIdentity.ino
          || (await fs.realpath(absPath)) !== opts.expectedFileIdentity.realPath
        ) {
          return { ok: false, reason: 'FILE_IDENTITY_CHANGED' };
        }
      }
      sentFiles.push({ peerId, absPath, expectedFileIdentity: opts?.expectedFileIdentity });
      afterWechatSend?.();
      return { ok: true, messageId: 'wx-file-1' };
    },
  };

  const h = createHarness({ workingDir: workDir });
  const { providers } = createHostImChannelMcpProviders({
    ...h.ports,
    getWechatIm: () => fakeWechat,
    getPluginRegistry: h.pluginRegistry,
  });
  const wechatProvider = providers.find((p) => p.name === 'cindy_wechat')!;
  assert.ok(wechatProvider);
  const conn = await connectProvider(wechatProvider, h.context);
  t.after(() => conn.close());

  const listed = await conn.callTool('list_tools');
  assert.equal(listed.isError, false);
  assert.match(listed.raw, /send_message_to_user/);
  assert.match(listed.raw, /send_file_to_user/);

  const okMsg = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'hello wechat' } });
  assert.equal(okMsg.isError, false, okMsg.raw);
  assert.deepEqual(sentTexts, [{ peerId: 'peer-active', text: 'hello wechat' }]);

  const okFile = await conn.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: insideDoc } });
  assert.equal(okFile.isError, false, okFile.raw);
  assert.equal(h.authorizePathCalls.length, 0);
  assert.ok(sentFiles[0]?.expectedFileIdentity);

  const badOutsideDoc = await conn.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: outsideDoc } });
  assert.equal(badOutsideDoc.isError, true);
  assert.equal(badOutsideDoc.body.errorCode, 'PATH_OUT_OF_BOUNDS');

  h.setAuthorizePathDecision({ allowed: false });
  const deniedOutsideImg = await conn.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: outsidePng } });
  assert.equal(deniedOutsideImg.isError, true);
  assert.equal(h.authorizePathCalls.length, 1);
  assert.equal(sentFiles.length, 1);

  h.setAuthorizePathDecision({ allowed: true });
  const allowedOutsideImg = await conn.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: outsidePng } });
  assert.equal(allowedOutsideImg.isError, false, allowedOutsideImg.raw);
  assert.equal(sentFiles.length, 2);

  h.setAuthorizePathDecision({
    allowed: true,
    onAuthorize: async () => {
      await fs.rename(replacementPng, outsidePng);
    },
  });
  const swappedImg = await conn.callTool('call_tool', { name: 'send_file_to_user', args: { absPath: outsidePng } });
  assert.equal(swappedImg.isError, true);
  assert.equal(sentFiles.length, 2);
  h.setAuthorizePathDecision({ allowed: true });

  const releaseGuest = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'wechat',
      botId: 'wx-1',
      laneUserId: 'peer-guest',
      chatId: 'peer-guest',
      chatKind: 'direct',
      requesterIsOwner: false,
      companion: true,
    },
  });
  const guestRes = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'from guest' } });
  assert.equal(guestRes.isError, true);
  assert.equal(sentTexts.length, 1);
  releaseGuest();

  const releaseOther = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'discord',
      botId: 'disc-1',
      laneUserId: 'g/10/20',
      chatId: '20',
      chatKind: 'group',
      requesterIsOwner: true,
      companion: false,
    },
  });
  const crossRes = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'cross channel' } });
  assert.equal(crossRes.isError, true);
  assert.equal(sentTexts.length, 1);
  releaseOther();

  const releaseOwner = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'wechat',
      botId: 'wx-1',
      laneUserId: 'peer-owner-dm',
      chatId: 'peer-owner-dm',
      chatKind: 'direct',
      requesterIsOwner: true,
      companion: false,
    },
  });
  const ownerRes = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'owner dm' } });
  assert.equal(ownerRes.isError, false, ownerRes.raw);
  assert.equal(sentTexts.at(-1)?.peerId, 'peer-owner-dm');

  beforeWechatSend = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  };
  const heldRes = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'should abort on hold' } });
  assert.equal(heldRes.isError, true);
  assert.equal(sentTexts.length, 2);
  beforeWechatSend = null;
  h.setHold(null);

  const wxCountBeforePostHold = sentTexts.length;
  afterWechatSend = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  };
  const postHoldWx = await conn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'delivered then held' } });
  assert.equal(postHoldWx.isError, false, postHoldWx.raw);
  assert.equal(sentTexts.length, wxCountBeforePostHold + 1);
  afterWechatSend = null;
  h.setHold(null);
  releaseOwner();
});

test('cindy_discord on Host enforces personal owner access, lane/owner-only edit/delete, path auth, and mid-flight hold/release/account stop', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-discord-mcp-'));
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(workDir);
  await fs.mkdir(outsideDir);
  const insideFile = path.join(workDir, 'ok.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  await fs.writeFile(insideFile, 'inside');
  await fs.writeFile(outsideFile, 'outside');

  let afterFetchHook: (() => void) | null = null;
  const discord = await createFakeDiscordIm({ afterChannelFetch: () => afterFetchHook?.() });
  t.after(async () => {
    resetChannelToolScopeForTests();
    await discord.im.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  const h = createHarness({ workingDir: workDir });
  let discordRunning = true;
  const { providers } = createHostImChannelMcpProviders({
    ...h.ports,
    getPersonalDiscordIm: (check) => {
      check();
      if (!discordRunning) throw new Error('Discord is paused');
      return {
        im: discord.im,
        assertCurrent: () => {
          check();
          if (!discordRunning) throw new Error('Discord is paused');
        },
      };
    },
    getPluginRegistry: h.pluginRegistry,
  });
  const discordProvider = providers.find((p) => p.name === 'cindy_discord')!;
  const conn = await connectProvider(discordProvider, h.context);
  t.after(() => conn.close());

  const listed = await conn.callTool('list_tools');
  assert.equal(listed.isError, false);
  const sendOk = await conn.callTool('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'hello discord' } });
  assert.equal(sendOk.isError, false, sendOk.raw);
  assert.equal(discord.restCalls.filter((c) => c.method === 'post').length, 1);

  h.setAuthorizePathDecision({ allowed: false });
  const fileDenied = await conn.callTool('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: outsideFile } });
  assert.equal(fileDenied.isError, true);
  assert.equal(fileDenied.body.errorCode, 'FILE_ACCESS_DENIED');
  assert.equal(h.authorizePathCalls.length, 1);

  h.setAuthorizePathDecision({ allowed: true });
  const fileAllowed = await conn.callTool('call_tool', { name: 'send_file', args: { lane: 'g/10/20/30', path: outsideFile } });
  assert.equal(fileAllowed.isError, false, fileAllowed.raw);
  assert.equal(discord.sentFiles.length, 1);

  h.setSharedGuest(true);
  const guestDenied = await conn.callTool('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'guest' } });
  assert.equal(guestDenied.isError, true);
  assert.equal(guestDenied.body.errorCode, 'DISCORD_TRIGGER_TRANSPORT_REQUIRED');
  h.setSharedGuest(false);

  const releaseMember = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'discord',
      im: discord.im,
      botId: '2',
      laneUserId: 'g/10/20/30',
      chatId: '30',
      chatKind: 'group',
      requesterIsOwner: false,
      triggerMessageId: '8',
      companion: false,
    },
  });
  const editDenied = await conn.callTool('call_tool', { name: 'edit_message', args: { message_id: '90', text: 'nope' } });
  assert.equal(editDenied.body.errorCode, 'DISCORD_OWNER_REQUIRED');
  const delDenied = await conn.callTool('call_tool', { name: 'delete_message', args: { message_id: '90' } });
  assert.equal(delDenied.body.errorCode, 'DISCORD_OWNER_REQUIRED');
  const crossLane = await conn.callTool('call_tool', { name: 'history', args: { lane: '1' } });
  assert.equal(crossLane.body.errorCode, 'DISCORD_LANE_DENIED');

  const postsBefore = discord.restCalls.filter((c) => c.method === 'post').length;
  afterFetchHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  };
  const midFlightHold = await conn.callTool('call_tool', { name: 'send_message', args: { text: 'must stop' } });
  assert.equal(midFlightHold.isError, true);
  assert.equal(midFlightHold.body.errorCode, 'DISCORD_CALLER_CHANGED');
  assert.equal(discord.restCalls.filter((c) => c.method === 'post').length, postsBefore);
  afterFetchHook = null;
  h.setHold(null);

  afterFetchHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
    h.setHold(null);
  };
  const holdThenRelease = await conn.callTool('call_tool', { name: 'send_message', args: { text: 'must stop after release' } });
  assert.equal(holdThenRelease.isError, true);
  assert.equal(holdThenRelease.body.errorCode, 'DISCORD_CALLER_CHANGED');
  assert.equal(discord.restCalls.filter((c) => c.method === 'post').length, postsBefore);
  afterFetchHook = null;
  releaseMember();

  discordRunning = false;
  const pausedRes = await conn.callTool('status');
  assert.equal(pausedRes.isError, true);
});

test('cindy_telegram_bot on Host enforces active scope, guest/owner-only pin/delete/call_api, topic lane, download safety, path auth, and mid-flight hold/release stop', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-telegram-mcp-'));
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(workDir);
  await fs.mkdir(outsideDir);
  const insideFile = path.join(workDir, 'chart.png');
  const outsideFile = path.join(outsideDir, 'private.txt');
  await fs.writeFile(insideFile, 'png');
  await fs.writeFile(outsideFile, 'secret');
  t.after(async () => {
    resetChannelToolScopeForTests();
    await fs.rm(root, { recursive: true, force: true });
  });

  const h = createHarness({ workingDir: workDir, vendorOptions: { source: 'telegram', telegramChatId: '123' } });
  const { providers } = createHostImChannelMcpProviders({
    ...h.ports,
    getPluginRegistry: h.pluginRegistry,
  });
  const tgProvider = providers.find((p) => p.name === 'cindy_telegram_bot')!;
  assert.equal(tgProvider.isEnabled?.(h.context), true);
  assert.equal(tgProvider.isEnabled?.({ agentKind: 'claude-code', workingDir: workDir }), false);

  const conn = await connectProvider(tgProvider, h.context);
  t.after(() => conn.close());

  const names = await conn.listTools();
  assert.deepEqual([...names].sort(), [
    'call_api',
    'delete_message',
    'download_file',
    'get_chat',
    'pin_message',
    'send_media',
    'send_poll',
    'send_text',
    'set_reaction',
  ]);

  const noScope = await conn.callTool('send_text', { text: 'hi' });
  assert.equal(noScope.isError, true);
  assert.equal(noScope.body.errorCode, 'NO_ACTIVE_TELEGRAM_SCOPE');

  const tg = createFakeTelegramTransport();
  const groupScope: TelegramToolScope = {
    channel: 'telegram',
    im: tg,
    botId: '999',
    laneUserId: 'g/-100/7',
    chatId: '-100',
    threadId: '7',
    chatKind: 'group',
    requesterIsOwner: false,
    triggerMessageId: '81',
    companion: false,
  };
  const releaseGroup = beginChannelToolScope({ sessionId: 'sess-1', sessionInstanceId: 'inst-1', scope: groupScope });

  const groupText = await conn.callTool('send_text', { text: 'in-lane ok' });
  assert.equal(groupText.isError, false, groupText.raw);
  assert.equal((await conn.callTool('pin_message', {})).body.errorCode, 'PERMISSION_DENIED');
  assert.equal((await conn.callTool('delete_message', { message_id: '81' })).body.errorCode, 'PERMISSION_DENIED');
  assert.equal((await conn.callTool('call_api', { method: 'banChatMember', params: { user_id: 2 } })).body.errorCode, 'PERMISSION_DENIED');
  assert.equal((await conn.callTool('call_api', { method: 'getUpdates' })).body.errorCode, 'PERMISSION_DENIED');
  assert.equal((await conn.callTool('send_media', { kind: 'document', path: outsideFile })).body.errorCode, 'PERMISSION_DENIED');
  assert.equal(h.authorizePathCalls.length, 0);

  const callsBeforeTopic = tg.calls.length;
  const crossTopic = await conn.callTool('call_api', {
    method: 'sendLocation',
    params: { chat_id: '-100', message_thread_id: 99, latitude: 1, longitude: 2 },
  });
  assert.equal(crossTopic.isError, true);
  assert.equal(crossTopic.body.errorCode, 'PERMISSION_DENIED');
  assert.equal(tg.calls.length, callsBeforeTopic);

  const sameTopic = await conn.callTool('call_api', {
    method: 'sendLocation',
    params: { chat_id: '-100', latitude: 1, longitude: 2 },
  });
  assert.equal(sameTopic.isError, false, sameTopic.raw);
  assert.equal(tg.calls.at(-1)?.params.message_thread_id, 7);

  h.setSharedGuest(true);
  assert.equal((await conn.callTool('send_text', { text: 'shared guest' })).body.errorCode, 'NO_ACTIVE_TELEGRAM_SCOPE');
  h.setSharedGuest(false);
  releaseGroup();

  const releaseOwnerGroup = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: { ...groupScope, requesterIsOwner: true },
  });
  const ownerOtherTopic = await conn.callTool('call_api', {
    method: 'sendLocation',
    params: { chat_id: '-100', message_thread_id: 99, latitude: 1, longitude: 2 },
  });
  assert.equal(ownerOtherTopic.isError, false, ownerOtherTopic.raw);
  assert.equal(tg.calls.at(-1)?.params.message_thread_id, 99);
  releaseOwnerGroup();

  let beforeCallHook: (() => void) | null = null;
  let beforeSendMediaHook: (() => void) | null = null;
  let beforeDownloadHook: (() => void) | null = null;
  const tgOwner = createFakeTelegramTransport({
    beforeCall: () => beforeCallHook?.(),
    beforeSendMedia: () => beforeSendMediaHook?.(),
    beforeDownload: () => beforeDownloadHook?.(),
  });
  const releaseOwner = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'telegram',
      im: tgOwner,
      botId: '999',
      laneUserId: '123',
      chatId: '123',
      threadId: '',
      chatKind: 'direct',
      requesterIsOwner: true,
      triggerMessageId: '5',
      companion: false,
    },
  });

  h.setAuthorizePathDecision({ allowed: false });
  assert.equal((await conn.callTool('send_media', { kind: 'document', path: outsideFile })).body.errorCode, 'PERMISSION_DENIED');
  assert.equal(h.authorizePathCalls.length, 1);
  assert.equal(tgOwner.mediaCalls.length, 0);

  h.setAuthorizePathDecision({ allowed: true });
  const mediaOk = await conn.callTool('send_media', { kind: 'document', path: outsideFile });
  assert.equal(mediaOk.isError, false, mediaOk.raw);
  assert.equal(tgOwner.mediaCalls.length, 1);
  assert.ok(tgOwner.mediaCalls[0]?.expectedFileIdentity);

  assert.equal((await conn.callTool('pin_message', {})).isError, false);
  assert.equal((await conn.callTool('delete_message', { message_id: '5' })).isError, false);

  const echoesBefore = tgOwner.echoes.length;
  const callsBeforePostHold = tgOwner.calls.length;
  beforeCallHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  };
  const heldAfterDelivery = await conn.callTool('send_text', { text: 'delivered then held' });
  assert.equal(heldAfterDelivery.isError, false, heldAfterDelivery.raw);
  assert.equal(tgOwner.calls.length, callsBeforePostHold + 1);
  assert.equal(tgOwner.echoes.length, echoesBefore);
  beforeCallHook = null;
  h.setHold(null);

  const callsBeforeReleaseAfterDelivery = tgOwner.calls.length;
  beforeCallHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
    h.setHold(null);
  };
  const holdThenReleaseAfterDelivery = await conn.callTool('send_text', { text: 'delivered then held and released' });
  assert.equal(holdThenReleaseAfterDelivery.isError, false, holdThenReleaseAfterDelivery.raw);
  assert.equal(tgOwner.calls.length, callsBeforeReleaseAfterDelivery + 1);
  assert.equal(tgOwner.echoes.length, echoesBefore);
  beforeCallHook = null;

  assert.equal((await conn.callTool('download_file', { file_id: 'f-1', file_name: '..' })).body.errorCode, 'INVALID_ARGS');
  assert.equal((await conn.callTool('download_file', { file_id: 'f-1', file_name: 'a/b.txt' })).body.errorCode, 'INVALID_ARGS');
  assert.equal(tgOwner.downloads.length, 0);

  const downloadLink = path.join(workDir, 'telegram-downloads');
  await fs.symlink(outsideDir, downloadLink);
  const symlinkEscape = await conn.callTool('download_file', { file_id: 'f-1', file_name: 'escape.txt' });
  assert.equal(symlinkEscape.isError, true);
  assert.equal(symlinkEscape.body.errorCode, 'PERMISSION_DENIED');
  assert.equal(tgOwner.downloads.length, 0);
  await fs.unlink(downloadLink);

  beforeDownloadHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  };
  const heldDownload = await conn.callTool('download_file', { file_id: 'f-2', file_name: 'safe.txt' });
  assert.equal(heldDownload.isError, true);
  assert.equal(heldDownload.body.errorCode, 'HOST_HOLD');
  assert.equal(tgOwner.downloads.length, 0);
  beforeDownloadHook = null;
  h.setHold(null);

  const okDownload = await conn.callTool('download_file', { file_id: 'f-3', file_name: 'safe.txt' });
  assert.equal(okDownload.isError, false, okDownload.raw);
  assert.equal(tgOwner.downloads.length, 1);

  releaseOwner();

  const releaseReplyUnknownOwner = beginTelegramReplyMediaScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: { im: tgOwner, laneUserId: '123' },
    isActive: () => true,
  });
  const authBeforeReply = h.authorizePathCalls.length;
  const replyUnknownOutside = await conn.callTool('send_media', { kind: 'document', path: outsideFile });
  assert.equal(replyUnknownOutside.isError, true);
  assert.equal(replyUnknownOutside.body.errorCode, 'PERMISSION_DENIED');
  assert.equal(h.authorizePathCalls.length, authBeforeReply);
  releaseReplyUnknownOwner();

  const releaseReply = beginTelegramReplyMediaScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: { im: tgOwner, laneUserId: '123', requesterIsOwner: true },
    isActive: () => true,
  });
  h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
  assert.equal((await conn.callTool('send_media', { kind: 'photo', path: insideFile })).body.errorCode, 'NO_ACTIVE_TELEGRAM_SCOPE');
  h.setHold(null);

  const mediaBeforeHoldRelease = tgOwner.mediaCalls.length;
  beforeSendMediaHook = () => {
    h.setHold({ holder: 'desktop', reason: 'profile-handed-over' } as unknown as ProfileHold);
    h.setHold(null);
  };
  const replyHoldRelease = await conn.callTool('send_media', { kind: 'photo', path: insideFile });
  assert.equal(replyHoldRelease.isError, true);
  assert.equal(replyHoldRelease.body.errorCode, 'CALLER_CHANGED');
  assert.equal(tgOwner.mediaCalls.length, mediaBeforeHoldRelease);
  beforeSendMediaHook = null;
  releaseReply();
});

test('bindHostProfileServices.tools wires live profileHold into imChannels and all 3 MCPs refuse immediately when held', async (t) => {
  const discord = await createFakeDiscordIm();
  t.after(async () => {
    resetChannelToolScopeForTests();
    await discord.im.dispose();
  });
  const h = createHarness({ vendorOptions: { source: 'telegram', telegramChatId: '123' } });
  const wechatSent: string[] = [];
  const fakeWechat: HostWechatImLike = {
    getActivePeerIdForSession: () => 'peer-1',
    getMostRecentPeerId: async () => 'peer-1',
    sendText: async (_peerId, text) => { wechatSent.push(text); return { messageId: 'm1' }; },
    sendFile: async () => ({ ok: true, messageId: 'f1' }),
  };
  const fakeTg = createFakeTelegramTransport();
  let holdReason: ProfileHold | null = 'profile-in-use-by-desktop';
  const services = bindHostProfileServices({
    profileHoldReason: () => holdReason,
    profileHoldGeneration: () => h.ports.holdGeneration(),
  });
  const hostTools = services.tools({
    profileDir: os.tmpdir(),
    ownerId: 'owner-1',
    owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    current: () => true,
    getGhost: () => null,
    getSession: h.ports.getSession as never,
    confirmations: {} as never,
    t: (k) => k,
    imChannels: {
      holdGeneration: h.ports.holdGeneration,
      getInputState: h.ports.getInputState,
      isActiveInputAccountScoped: h.ports.isActiveInputAccountScoped,
      isSharedGuestTurnActive: h.ports.isSharedGuestTurnActive,
      isSessionSharedTaskActive: h.ports.isSessionSharedTaskActive,
      getDb: h.ports.getDb,
      getActiveOwnerScopeKey: h.ports.getActiveOwnerScopeKey,
      isBoundaryPending: h.ports.isBoundaryPending,
      loadSessionRow: h.ports.loadSessionRow,
      authorizePath: h.ports.authorizePath,
      getWechatIm: () => fakeWechat,
      getPersonalDiscordIm: (check) => { check(); return { im: discord.im, assertCurrent: check }; },
      getPluginRegistry: h.pluginRegistry,
    },
  });
  assert.ok(hostTools.imChannelCaller);
  const wxProvider = hostTools.providers.find((p) => p.name === 'cindy_wechat')!;
  const dcProvider = hostTools.providers.find((p) => p.name === 'cindy_discord')!;
  const tgProvider = hostTools.providers.find((p) => p.name === 'cindy_telegram_bot')!;
  const wxConn = await connectProvider(wxProvider, h.context);
  const dcConn = await connectProvider(dcProvider, h.context);
  const tgConn = await connectProvider(tgProvider, h.context);
  t.after(async () => {
    await wxConn.close();
    await dcConn.close();
    await tgConn.close();
  });

  const wxHeld = await wxConn.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'blocked' } });
  assert.equal(wxHeld.isError, true);
  assert.equal(wechatSent.length, 0);

  const dcHeld = await dcConn.callTool('call_tool', { name: 'send_message', args: { lane: 'g/10/20/30', text: 'blocked' } });
  assert.equal(dcHeld.isError, true);
  assert.equal(dcHeld.body.errorCode, 'DISCORD_CALLER_CHANGED');
  assert.equal(discord.restCalls.length, 0);

  const releaseTg = beginChannelToolScope({
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    scope: {
      channel: 'telegram',
      im: fakeTg,
      botId: '999',
      laneUserId: '123',
      chatId: '123',
      threadId: '',
      chatKind: 'direct',
      requesterIsOwner: true,
      triggerMessageId: '5',
      companion: false,
    },
  });
  const tgHeld = await tgConn.callTool('send_text', { text: 'blocked' });
  assert.equal(tgHeld.isError, true);
  assert.equal(tgHeld.body.errorCode, 'NO_ACTIVE_TELEGRAM_SCOPE');
  assert.equal(fakeTg.calls.length, 0);
  releaseTg();

  holdReason = null;
  hostTools.imChannelCaller!.captureHostBoundary().assertCurrent();
});
