import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import { beginChannelToolScope, type FeishuToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { beginGroupHistoryAccess } from '../../../desktop/src/main/im/shared/groupHistoryAccess.js';
import { personalFeishuConnection } from '../../../desktop/src/main/im/feishu/personalCards.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { hookGroupMessages, imNotificationOrigins, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { loadFeishuSdk } from '../../../../packages/lizi-im/src/feishu/sdk.js';
import type { connectProvider } from './im-channel-mcp-harness.js';

const FEISHU_ORIGIN = 'https://open.feishu.cn';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const APP_ID = 'cli_0123456789abcdef';
const LANE = { provider: `feishu-personal:${APP_ID}`, chatId: 'oc_group', threadId: '' };

async function startFakeFeishu() {
  const requests: Array<{ method: string; path: string; body: string }> = [];
  let sent = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const reply = (data: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', ...(data as object) }));
      };
      if (url.pathname === '/callback/ws/endpoint') {
        const { port } = server.address() as AddressInfo;
        return reply({ data: {
          URL: `ws://127.0.0.1:${port}/ws?device_id=1&service_id=1`,
          ClientConfig: { PingInterval: 120, ReconnectCount: 0, ReconnectInterval: 120, ReconnectNonce: 1 },
        } });
      }
      if (url.pathname.startsWith('/open-apis/auth/')) return reply({ tenant_access_token: 't-fixture', expire: 7200 });
      const body = Buffer.concat(chunks).toString('utf8');
      if (url.pathname.startsWith('/open-apis/im/')) requests.push({ method: req.method ?? '', path: url.pathname, body: body.slice(0, 2000) });
      if (/\/resources\//.test(url.pathname)) {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(PNG);
      }
      if (url.pathname.endsWith('/reactions')) return reply({ data: { reaction_id: 'reaction-1' } });
      if (url.pathname.endsWith('/im/v1/files')) return reply({ data: { file_key: 'file_1' } });
      if (req.method === 'GET' && url.pathname.endsWith('/messages/om_image')) {
        return reply({ data: { items: [{
          message_id: 'om_image', chat_id: LANE.chatId, msg_type: 'image', deleted: false,
          sender: { id: 'ou_member', sender_type: 'user' }, body: { content: JSON.stringify({ image_key: 'img_1' }) },
        }] } });
      }
      if (req.method === 'POST' && /\/im\/v1\/messages(\/[^/]+\/reply)?$/.test(url.pathname)) {
        return reply({ data: { message_id: `om_sent_${++sent}`, chat_id: 'oc_sent' } });
      }
      return reply({ data: { name: 'Fixture group' } });
    });
  });
  const sockets = new WebSocketServer({ server });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export async function runFeishuProbe(args: {
  providers: LiziMcpProvider[];
  context: LiziMcpSessionContext & { sessionId: string; sessionInstanceId: string };
  workDir: string;
  connect: (provider: LiziMcpProvider, context: LiziMcpSessionContext) => ReturnType<typeof connectProvider>;
}) {
  const { context, workDir, connect } = args;
  const bot = args.providers.find(provider => provider.name === 'cindy_feishu_bot');
  const history = args.providers.find(provider => provider.name === 'cindy_group_history');
  const im = personalFeishuConnection();
  if (!bot || !history || !im) return { mounted: false as const, bot: !!bot, history: !!history, connection: !!im };

  const fake = await startFakeFeishu();
  const sdk = await loadFeishuSdk();
  const http = sdk.defaultHttpInstance as unknown as {
    interceptors: { request: { use(run: (config: { url?: string }) => unknown): number; eject(id: number): void } };
  };
  const redirect = http.interceptors.request.use(config => {
    const target = new URL(config.url ?? '');
    if (target.origin !== FEISHU_ORIGIN) throw new Error('unexpected Feishu origin');
    config.url = fake.origin + target.pathname + target.search;
    return config;
  });
  const originalHost = im.scope.host!;
  const secrets = new Map<string, string>();
  im.scope.host = { ...originalHost, secrets: {
    read: key => secrets.get(key) ?? null,
    write: (key, value) => { secrets.set(key, value); return true; },
    remove: key => { secrets.delete(key); },
    isAvailable: () => true,
  } };
  im.setLifecycleAnnouncement(false);
  const releases: Array<() => void> = [];
  const begin = (scope: Partial<FeishuToolScope>) => {
    const release = beginChannelToolScope({
      sessionId: context.sessionId, sessionInstanceId: context.sessionInstanceId,
      scope: {
        channel: 'feishu', im, botId: APP_ID, laneUserId: 'g/oc_group', chatId: LANE.chatId, threadId: '',
        chatKind: 'group', requesterIsOwner: false, triggerMessageId: 'om_trigger', companion: false, ...scope,
      },
    });
    releases.push(release);
    return release;
  };
  try {
    // The connection was initialized before the fake secret store was installed.
    if (!im.setLifecycleAnnouncement(false)) throw new Error('Could not disable fixture lifecycle announcements');
    const enabledBefore = bot.isEnabled?.(context) === true;
    const { verdict } = await im.saveCredentials({ appId: APP_ID, appSecret: 'not-a-real-secret', service: 'feishu', ownerOpenId: 'ou_owner' });
    const enabledAfter = bot.isEnabled?.(context) === true;
    const inside = path.join(workDir, 'report.txt');
    const outside = path.join(path.dirname(workDir), `${path.basename(workDir)}-outside.txt`);
    await fs.writeFile(inside, 'fixture report');
    await fs.writeFile(outside, 'private');
    const tools = await connect(bot, context);
    const past = await connect(history, context);
    try {
      const toolNames = await tools.listTools();
      const release = begin({});
      const beforeLane = fake.requests.map(({ method, path: route, body }) => `${method} ${route} ${body}`);
      const start = fake.requests.length;
      const reply = await tools.callTool('send_text', { text: 'real-host-feishu-reply', reply_to_message_id: 'om_trigger' });
      const file = await tools.callTool('send_file', { path: inside });
      const fileDenied = await tools.callTool('send_file', { path: outside });
      const reaction = await tools.callTool('set_reaction', { emoji_type: 'DONE' });
      const api = await tools.callTool('call_api', { method: 'GET', path: '/open-apis/im/v1/chats/oc_group' });
      const lane = fake.requests.slice(start);
      release();
      const afterTurn = await tools.callTool('send_text', { text: 'too late' });

      const db = getDbClient().drizzle;
      await db.insert(sessions).values({ id: context.sessionId, source: 'desktop', createdAt: 1, updatedAt: 1 });
      const releaseWechat = beginChannelToolScope({
        sessionId: context.sessionId, sessionInstanceId: context.sessionInstanceId,
        scope: { channel: 'wechat', botId: 'wx', laneUserId: 'wx-owner', chatId: 'wx-owner', chatKind: 'direct', requesterIsOwner: true, companion: false },
      });
      releases.push(releaseWechat);
      const noticeStart = fake.requests.length;
      const notice = await tools.callTool('call_tool', { name: 'send_message_to_user', args: { text: 'real-host-feishu-notice' } });
      const noticeRequests = fake.requests.slice(noticeStart);
      const linked = await db.select({ sessionId: imNotificationOrigins.sessionId }).from(imNotificationOrigins);
      releaseWechat();

      const row = (chatId: string, messageId: string, text: string) =>
        ({ provider: LANE.provider, chatId, messageId, author: 'Ann', text, sentAt: 1, createdAt: 1 });
      await db.insert(hookGroupMessages).values([
        row(LANE.chatId, 'om_image', 'launch plan in this group'), row('oc_other', 'om_other', 'launch plan in another group'),
      ]);
      const noAccess = await past.callTool('search', { query: 'launch' });
      const releaseHistory = beginGroupHistoryAccess({
        sessionId: context.sessionId, sessionInstanceId: context.sessionInstanceId,
        scope: { access: 'lane', provider: LANE.provider, lane: LANE,
          readMessageImages: id => im.readHistoryImages(id, LANE.chatId, LANE.threadId) },
      });
      releases.push(releaseHistory);
      const found = await past.callTool('search', { query: 'launch' });
      const otherGroup = await past.callTool('search', { query: 'launch', lane: { ...LANE, chatId: 'oc_other' } });
      const image = await past.callTool('get_images', { message_id: 'om_image' });
      return {
        mounted: true as const, verdict, enabledBefore, enabledAfter, toolNames, reply, file, fileDenied, reaction, api, beforeLane, lane,
        afterTurn, notice, noticeRequests, linked, noAccess, found, otherGroup, image,
      };
    } finally {
      await tools.close();
      await past.close();
      await fs.rm(outside, { force: true });
    }
  } finally {
    for (const release of releases) release();
    await im.clearCredentials().catch(() => undefined);
    im.scope.host = originalHost;
    http.interceptors.request.eject(redirect);
    await fake.close();
  }
}
