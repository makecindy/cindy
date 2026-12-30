import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DiscordIM, type DiscordIMOptions, type IMHost } from '@cindy/im';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import {
  beginChannelToolScope,
  resetChannelToolScopeForTests,
  type TelegramToolTransport,
} from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { createImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import type { ImChannelAdapter } from '../../../desktop/src/main/im/shared/types.js';
import type { createHostAgentGraph } from '../agent/runtime.js';

let latestProviders: LiziMcpProvider[] = [];
let latestGraph: ReturnType<typeof createHostAgentGraph> | null = null;
let probeServer: http.Server | null = null;

function ensureProbeServer(): void {
  if (probeServer || process.env.CINDY_TEST_IM_MCP_PROBE !== '1') return;
  probeServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/run') {
      res.writeHead(404).end();
      return;
    }
    void runProbe().then(
      (payload) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      },
      (error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        const code =
          error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined;
        const message = error instanceof Error ? error.message : String(error);
        res.end(JSON.stringify({
          ok: false,
          ...(code ? { code } : {}),
          error: message,
        }));
      },
    );
  });
  probeServer.listen(0, '127.0.0.1', () => {
    const addr = probeServer?.address();
    if (addr && typeof addr === 'object') {
      process.send?.({ type: 'cindy-im-mcp-probe-ready', port: addr.port });
    }
  });
  probeServer.unref();
}

export function recordRealHostProviders(providers: LiziMcpProvider[]): void {
  latestProviders = [...providers];
  ensureProbeServer();
}

export function recordRealHostAgentGraph(graph: ReturnType<typeof createHostAgentGraph>): void {
  latestGraph = graph;
  ensureProbeServer();
}

async function connect(provider: LiziMcpProvider, ctx: LiziMcpSessionContext) {
  const sdk = provider.toClaudeSdkConfig(ctx) as {
    type: 'sdk';
    instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer;
  };
  const client = new Client({ name: 'real-host-im-probe', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([sdk.instance.connect(serverTx), client.connect(clientTx)]);
  return {
    listTools: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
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

async function runProbe() {
  const names = latestProviders.map((p) => p.name);
  const wechatProvider = latestProviders.find((p) => p.name === 'cindy_wechat');
  const discordProvider = latestProviders.find((p) => p.name === 'cindy_discord');
  const telegramProvider = latestProviders.find((p) => p.name === 'cindy_telegram_bot');
  if (!wechatProvider || !discordProvider || !telegramProvider || !latestGraph) {
    return {
      ok: false,
      providerNames: names,
      missing: [
        ...(!wechatProvider ? ['cindy_wechat'] : []),
        ...(!discordProvider ? ['cindy_discord'] : []),
        ...(!telegramProvider ? ['cindy_telegram_bot'] : []),
        ...(!latestGraph ? ['agentGraph'] : []),
      ],
    };
  }

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'real-host-im-probe-work-'));
  const session = {
    id: 'real-host-im-probe-session',
    instanceId: 'real-host-im-probe-inst-1',
    isTurnRunning: () => true,
  };
  const originalGetSession = latestGraph.maker.getSession.bind(latestGraph.maker);
  latestGraph.maker.getSession = ((id: string) =>
    id === session.id ? (session as unknown as ReturnType<typeof originalGetSession>) : originalGetSession(id)
  ) as typeof latestGraph.maker.getSession;
  const baseCtx: LiziMcpSessionContext = {
    agentKind: 'claude-code',
    workingDir: workDir,
    sessionId: session.id,
    sessionInstanceId: session.instanceId,
  };

  const wechatSent: Array<{ peerId: string; text: string }> = [];
  const fakeWechatIm = {
    getStatus: () => ({ kind: 'connected' as const, appId: 'fake-wx-bot' }),
    onMessage: () => () => {},
    onCardAction: () => () => {},
    onStatusChange: () => () => {},
    getActivePeerIdForSession: (id: string | undefined) => (id === session.id ? 'wx-owner-peer' : null),
    getMostRecentPeerId: async () => 'wx-owner-peer',
    sendText: async (peerId: string, text: string, opts?: { assertCurrent?: () => void }) => {
      opts?.assertCurrent?.();
      wechatSent.push({ peerId, text });
      return { messageId: 'wx-probe-msg-1' };
    },
    sendFile: async () => ({ ok: true, messageId: 'wx-probe-file-1' }),
  };
  const wechatOrchestrator = createImOrchestrator({
    channel: 'wechat',
    im: fakeWechatIm,
    output: { kind: 'chunked-text', im: fakeWechatIm },
    config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'auto', effortOverrides: {} },
    ui: {},
    sessions: {
      source: 'wechat',
      sessionIdFor: () => 'wx-s',
      defaultTitle: () => 'wx',
      generatedTitlePrefix: 'wx',
      workspaceKind: 'dialogue',
      ensureWorkingDir: () => workDir,
    },
    processingEmoji: '',
    buildVendorOptions: () => ({ source: 'wechat' }),
  } as unknown as ImChannelAdapter);

  const discordPosts: unknown[] = [];
  const secrets = new Map([
    ['discord-bot-token', 'fake-discord-token'],
    ['discord-owner-user-id', '1'],
    ['discord-bot-lifecycle-announcement', 'false'],
  ]);
  const channel = {
    id: '30',
    guildId: '10',
    parentId: '20',
    parent: { id: '20', guildId: '10', type: 0 },
    type: 11,
    name: 'probe-thread',
    isTextBased: () => true,
    isSendable: () => true,
    messages: {},
    permissionsFor: () => ({ has: () => true }),
    send: async () => ({ id: '91' }),
  };
  const sdk = {
    user: { id: '2' },
    rest: {
      get: async () => [],
      post: async (...args: unknown[]) => { discordPosts.push(args); return { id: '90' }; },
      put: async () => {},
      delete: async () => {},
      patch: async () => ({ id: '90' }),
    },
    channels: { fetch: async () => channel, cache: new Map([['30', channel]]) },
  };
  const discordHost: IMHost = {
    secrets: {
      read: (k) => secrets.get(k) ?? null,
      write: (k, v) => { secrets.set(k, v); return true; },
      remove: (k) => { secrets.delete(k); },
      isAvailable: () => true,
    },
    ipc: { handle() {}, broadcast() {}, throwIpcError() { throw new Error('invalid'); } },
    paths: { feishuMediaDir: workDir },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  type GatewayFactory = NonNullable<DiscordIMOptions['gatewayFactory']>;
  const fakeDiscordIm = new DiscordIM(discordHost, {
    gatewayFactory: (ev: Parameters<GatewayFactory>[0]) => ({
      appId: '2',
      botTag: 'fake',
      client: sdk,
      connect: async () => ev.onStatus({ kind: 'connected', appId: 'fake' }),
      destroy: async () => {},
    }) as unknown as ReturnType<GatewayFactory>,
    channelAccess: { read: () => ({ channels: [{ guildId: '10', channelId: '20', allowMembers: true }] }) },
  });
  await fakeDiscordIm.init();

  const tgCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeTg: TelegramToolTransport = {
    getBotApi: () => ({
      async call(method: string, params: Record<string, unknown> = {}) {
        tgCalls.push({ method, params });
        if (method === 'getChat') return { id: Number(params.chat_id), type: 'private', title: 'OwnerDM' } as never;
        return { message_id: 77, chat: { id: Number(params.chat_id), type: 'private' }, date: 1 } as never;
      },
      async callForm() { throw new Error('unexpected'); },
      fileUrl: (p: string) => `https://fixture.invalid/${p}`,
    }),
    getBotId: () => '999',
    getBotUsername: () => 'probe_tg_bot',
    resolveSendTarget: (userId: string) => ({ chat_id: userId }),
    recordOutboundEcho: () => {},
    sendMedia: async () => ({ messageId: '123|78' }),
    downloadFile: async () => ({ absPath: path.join(workDir, 'a'), fileName: 'a', size: 1 }),
  };

  try {
    const wxConn = await connect(wechatProvider, baseCtx);
    const wxTools = await wxConn.listTools();
    const wxList = await wxConn.callTool('list_tools');
    const releaseWxOwner = beginChannelToolScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: {
        channel: 'wechat',
        botId: 'fake-wx-bot',
        laneUserId: 'wx-owner-peer',
        chatId: 'wx-owner-peer',
        chatKind: 'direct',
        requesterIsOwner: true,
        companion: false,
      },
    });
    const wxSendOk = await wxConn.callTool('call_tool', {
      name: 'send_message_to_user',
      args: { text: 'real-host-wx-ok' },
    });
    releaseWxOwner();
    const releaseWxGuest = beginChannelToolScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: {
        channel: 'wechat',
        botId: 'fake-wx-bot',
        laneUserId: 'wx-guest-peer',
        chatId: 'wx-guest-peer',
        chatKind: 'direct',
        requesterIsOwner: false,
        companion: true,
      },
    });
    const wxGuestDenied = await wxConn.callTool('call_tool', {
      name: 'send_message_to_user',
      args: { text: 'real-host-wx-guest' },
    });
    releaseWxGuest();
    await wxConn.close();

    const dcConn = await connect(discordProvider, baseCtx);
    const dcTools = await dcConn.listTools();
    const releaseDcScope = beginChannelToolScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: {
        channel: 'discord',
        im: fakeDiscordIm,
        botId: '2',
        laneUserId: 'g/10/20/30',
        chatId: '30',
        chatKind: 'group',
        requesterIsOwner: false,
        triggerMessageId: '8',
        companion: false,
      },
    });
    const dcListInner = await dcConn.callTool('list_tools');
    const dcSendOk = await dcConn.callTool('call_tool', {
      name: 'send_message',
      args: { text: 'real-host-dc-ok' },
    });
    const dcEditDenied = await dcConn.callTool('call_tool', {
      name: 'edit_message',
      args: { message_id: '90', text: 'guest-edit' },
    });
    releaseDcScope();
    await dcConn.close();

    const tgCtx: LiziMcpSessionContext = {
      ...baseCtx,
      vendorOptions: { source: 'telegram', telegramChatId: '123' },
    };
    const tgEnabledForTelegram = telegramProvider.isEnabled?.(tgCtx) === true;
    const tgEnabledForDesktop = telegramProvider.isEnabled?.(baseCtx) === true;
    const tgConn = await connect(telegramProvider, tgCtx);
    const tgTools = await tgConn.listTools();
    const releaseTgOwner = beginChannelToolScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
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
    const tgChatOk = await tgConn.callTool('get_chat');
    const tgSendOk = await tgConn.callTool('send_text', { text: 'real-host-tg-ok' });
    releaseTgOwner();
    const releaseTgGuest = beginChannelToolScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: {
        channel: 'telegram',
        im: fakeTg,
        botId: '999',
        laneUserId: 'g/-100',
        chatId: '-100',
        threadId: '',
        chatKind: 'group',
        requesterIsOwner: false,
        triggerMessageId: '5',
        companion: false,
      },
    });
    const tgPinDenied = await tgConn.callTool('pin_message', {});
    releaseTgGuest();
    await tgConn.close();

    return {
      ok: true,
      providerNames: names,
      wechat: {
        tools: wxTools,
        listedRaw: wxList.raw,
        sendOk: wxSendOk,
        guestDenied: wxGuestDenied,
        sent: wechatSent,
      },
      discord: {
        tools: dcTools,
        listInnerOk: !dcListInner.isError,
        sendOk: dcSendOk,
        editDenied: dcEditDenied,
        postsCount: discordPosts.length,
      },
      telegram: {
        enabledForTelegram: tgEnabledForTelegram,
        enabledForDesktop: tgEnabledForDesktop,
        tools: tgTools,
        chatOk: tgChatOk,
        sendOk: tgSendOk,
        pinDenied: tgPinDenied,
        calls: tgCalls,
      },
    };
  } finally {
    latestGraph.maker.getSession = originalGetSession;
    resetChannelToolScopeForTests();
    wechatOrchestrator.unregister();
    await fakeDiscordIm.dispose();
    await fs.rm(workDir, { recursive: true, force: true });
  }
}
