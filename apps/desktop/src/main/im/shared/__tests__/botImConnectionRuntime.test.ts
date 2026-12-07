/**
 * 伙伴自有 IM 连接运行时: 添加 → 起实例 → 交凭证建连; 连不上整条撤销(记录 + 凭证);
 * 移除 → 归档专线、解绑、清凭证、注销编排器; 停止只放实例不删记录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { BlueBubblesIM, LocalWebhookReceiver, type IMHost } from '@cindy/im';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotImConnectionRecord } from '../../../../shared/botImConnection';

const h = vi.hoisted(() => ({
  root: '',
  ipcHandlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  secrets: new Map<string, string>(),
  botStatus: 'active' as string | null,
  archived: [] as string[],
  archiveCalls: [] as unknown[],
  sent: [] as Array<{ channel: string; payload: unknown }>,
  ownerKey: 'owner-a',
  drainWechat: vi.fn(async (update: () => void, isCurrent: () => boolean) => { if (isCurrent()) update(); }),
  /** 每次 Telegram setConfig 落盘前调用(测并发添加 / 建连期间切账号)。 */
  beforeTelegramSetConfig: null as (() => Promise<void> | void) | null,
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.root },
  ipcMain: { handle: vi.fn((name: string, handler: (event: unknown, payload: unknown) => unknown) => h.ipcHandlers.set(name, handler)) },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } },
    ],
  },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', 'owner-a', ...parts),
  activeOwnerScopeKey: () => h.ownerKey,
  isAppSessionBoundaryPending: () => false,
}));
// 记录存储(.js 说明符)与凭证存储(无后缀说明符)解析到同一个模块: 一份 mock 同时提供两者。
vi.mock('../../ownerScopedStorage.js', () => ({
  ownerScopedImUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', 'owner-a', ...parts),
  ownerScopedImSecrets: {
    isAvailable: () => true,
    read: (name: string) => h.secrets.get(name) ?? null,
    readResult: (name: string) =>
      h.secrets.has(name) ? { kind: 'value', value: h.secrets.get(name) } : { kind: 'missing' },
    write: (name: string, value: string) => {
      h.secrets.set(name, value);
      return true;
    },
    remove: (name: string) => {
      h.secrets.delete(name);
    },
  },
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => (h.botStatus === null ? [] : [{ status: h.botStatus }]) }),
        }),
      }),
    },
  }),
}));
vi.mock('../../../localDb/schema', () => ({ botProfiles: { id: 'id', status: 'status' } }));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('../../../localDb/ipc/bots', () => ({
  archiveBotChannelLanes: vi.fn(async (input: unknown) => {
    h.archiveCalls.push(input);
    return h.archived;
  }),
}));
vi.mock('../../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));

import {
  addBotImConnection,
  getBotIMessageConfig,
  updateBotIMessageConfig,
  buildBotImConnectionListPayload,
  configureBotImConnectionRuntime,
  configureTeammateIMessageGroup,
  registerBotImConnectionIpc,
  setWechatCompanionBinding,
  getBotFeishuTransport,
  getBotIMessageLaneTarget,
  listBotImConnectionGroups,
  removeBotImConnection,
  setBotImConnectionGroupMode,
  listBotImDiscordChannels,
  setBotImDiscordChannelAccess,
  removeBotImConnectionsForBot,
  startBotImConnections,
  stopBotImConnections,
  abortBotImInboundDownloads,
  __testing,
} from '../botImConnectionRuntime';
import { addBotImConnectionRecord, listBotImConnections, secretKeyPrefixFor } from '../botImConnectionStore';
import * as connectionStore from '../botImConnectionStore';
import { companionConnectionRouteKeyPrefix } from '../imBotBindingRoute';
import { blueBubblesStateStorage } from '../../imessage/storage';
import { __testing as laneTesting } from '../botImLaneRuntime';
import { setHostClientMode } from '../../../host-client-mode.js';
import { withBotProfileLocks } from '../../../maker-ipc/botProfileLock';
import { readWechatChannelSettings, writeWechatCompanionBinding, writeWechatWorkingDir } from '../../wechat/channelSettings';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../personalChannelStore';
import {
  adoptPersonalBot,
  configureBotImPersonalAdoption,
  switchPersonalBotReplyTarget,
  __testing as adoptionTesting,
  type PersonalBotTransport,
} from '../botImPersonalAdoption';

type StatusHandler = (status: { kind: string; appId?: string }) => void;

function fakeTelegram(prefix: string, opts: { connect: boolean }) {
  const handlers = new Set<StatusHandler>();
  let status: { kind: string; appId?: string; reason?: string } = { kind: 'idle' };
  const set = (next: typeof status) => {
    status = next;
    for (const handler of handlers) handler(next);
  };
  const im = {
    init: vi.fn(async () => {
      if (h.secrets.has(`${prefix}telegram-bot-token`)) set({ kind: 'connected', appId: '777' });
    }),
    dispose: vi.fn(async () => undefined),
    getStatus: () => status,
    onStatusChange: (handler: StatusHandler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    getConfigState: () => ({ status, ownerUserId: h.secrets.get(`${prefix}telegram-owner-user-id`) ?? null, botUsername: 'mia_bot' }),
    setConfig: vi.fn(async (payload: { token: string; ownerUserId: string }) => {
      await h.beforeTelegramSetConfig?.();
      if (telegramSaveTimesOutOnce) {
        // 传输层握手超时: 凭证已回滚, 只把「是超时」报上来。
        telegramSaveTimesOutOnce = false;
        set({ kind: 'error', reason: 'handshake timed out', code: 'network' } as typeof status);
        return { status, ownerUserId: null, botUsername: null, saveErrorStatus: status, saveTimedOut: true };
      }
      h.secrets.set(`${prefix}telegram-bot-token`, payload.token);
      h.secrets.set(`${prefix}telegram-owner-user-id`, payload.ownerUserId);
      if (!opts.connect) {
        h.secrets.delete(`${prefix}telegram-bot-token`);
        h.secrets.delete(`${prefix}telegram-owner-user-id`);
        set({ kind: 'error', reason: 'Unauthorized', code: 'auth' } as typeof status);
        return { status, ownerUserId: null, botUsername: null, saveErrorStatus: status };
      }
      set({ kind: 'connected', appId: '777' });
      // 原来的网关还在轮询同一个 token: Telegram 在连上之后才回 409。
      if (telegramConflictAfterConnect) setTimeout(() => set({ kind: 'conflict' }), 0);
      return { status, ownerUserId: payload.ownerUserId, botUsername: 'mia_bot' };
    }),
    disconnect: vi.fn(async () => {
      h.secrets.delete(`${prefix}telegram-bot-token`);
      h.secrets.delete(`${prefix}telegram-owner-user-id`);
      set({ kind: 'idle' });
      return { status };
    }),
  };
  return im;
}

type FakeStatus = { kind: string; appId?: string; reason?: string; code?: string };

/** 企业微信: 凭证同步落盘, 建连异步(下一拍才到终态)。 */
function fakeWecom(prefix: string, opts: { connect: boolean }) {
  const handlers = new Set<StatusHandler>();
  let status: FakeStatus = { kind: 'idle' };
  const set = (next: FakeStatus) => {
    status = next;
    for (const handler of handlers) handler(next);
  };
  return {
    init: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    getStatus: () => status,
    onStatusChange: (handler: StatusHandler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    getOwnerUserId: () => h.secrets.get(`${prefix}wecom-owner-user-id`) ?? '',
    presetOwnerUserId: vi.fn((ownerUserId: string) => {
      h.secrets.set(`${prefix}wecom-owner-user-id`, ownerUserId);
      return true;
    }),
    setConfig: vi.fn(async (payload: { botId: string; secret: string }) => {
      h.secrets.set(`${prefix}wecom-bot-id`, payload.botId);
      h.secrets.set(`${prefix}wecom-bot-secret`, payload.secret);
      set({ kind: 'connecting' });
      setTimeout(() => {
        if (opts.connect) set({ kind: 'connected', appId: payload.botId });
        else set({ kind: 'error', reason: 'bad secret' });
      }, 0);
      return { status, botId: payload.botId, ownerUserId: null };
    }),
    clearCredentials: vi.fn(async () => {
      h.secrets.delete(`${prefix}wecom-bot-id`);
      h.secrets.delete(`${prefix}wecom-bot-secret`);
      set({ kind: 'idle' });
      return { status, botId: null, ownerUserId: null };
    }),
  };
}

/** 钉钉: 先连通再落盘, 连不上抛错。 */
function fakeDingTalk(prefix: string, opts: { connect: boolean }) {
  const handlers = new Set<StatusHandler>();
  let status: FakeStatus = { kind: 'idle' };
  const set = (next: FakeStatus) => {
    status = next;
    for (const handler of handlers) handler(next);
  };
  return {
    init: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    getStatus: () => status,
    onStatusChange: (handler: StatusHandler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    getOwnerUserId: () => h.secrets.get(`${prefix}dingtalk-bot-owner-user-id`) ?? '',
    /** 账号边界中止在途入站下载（设置页那份单例的中止覆盖不到伙伴连接）。 */
    abortInboundDownloads: vi.fn(),
    saveCredentials: vi.fn(async (payload: { appKey: string; appSecret: string }) => {
      if (!opts.connect) {
        set({ kind: 'error', reason: 'stream refused' });
        throw new Error('DINGTALK_CONNECT_FAILED');
      }
      h.secrets.set(`${prefix}dingtalk-bot-app-key`, payload.appKey);
      h.secrets.set(`${prefix}dingtalk-bot-app-secret`, payload.appSecret);
      set({ kind: 'connected', appId: payload.appKey });
      return { status, appKey: payload.appKey, ownerUserId: null };
    }),
    clearCredentials: vi.fn(async () => {
      h.secrets.delete(`${prefix}dingtalk-bot-app-key`);
      h.secrets.delete(`${prefix}dingtalk-bot-app-secret`);
      set({ kind: 'idle' });
    }),
  };
}

/** Discord: status.appId 是展示用的 bot 标签, 路由身份是 botContextId(应用 id)。 */
function fakeDiscord(prefix: string, opts: { connect: boolean }) {
  const handlers = new Set<StatusHandler>();
  let status: FakeStatus = { kind: 'idle' };
  const set = (next: FakeStatus) => {
    status = next;
    for (const handler of handlers) handler(next);
  };
  return {
    init: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    getStatus: () => status,
    get botContextId() {
      return status.kind === 'connected' ? '9001' : '';
    },
    onStatusChange: (handler: StatusHandler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    getOwnerUserId: () => h.secrets.get(`${prefix}discord-owner-user-id`) ?? '',
    listGuilds: () => [
      {
        id: '200000000000000001',
        name: 'Guild',
        channels: [
          {
            id: '300000000000000001',
            name: 'general',
            permissions: { view: true, send: true, readHistory: true, embed: true, attachFiles: true, sendInThreads: true },
          },
        ],
      },
    ],
    setConfig: vi.fn(async (payload: { token: string; ownerUserId: string }) => {
      if (!opts.connect) {
        set({ kind: 'error', reason: 'Invalid token', code: 'auth' });
        return { status, ownerUserId: null, saveErrorStatus: status };
      }
      h.secrets.set(`${prefix}discord-bot-token`, payload.token);
      h.secrets.set(`${prefix}discord-owner-user-id`, payload.ownerUserId);
      set({ kind: 'connected', appId: 'Mia#1234' });
      return { status, ownerUserId: payload.ownerUserId };
    }),
    disconnect: vi.fn(async () => {
      h.secrets.delete(`${prefix}discord-bot-token`);
      h.secrets.delete(`${prefix}discord-owner-user-id`);
      set({ kind: 'idle' });
      return { status };
    }),
  };
}

function fakeOrchestrator() {
  return {
    channel: 'telegram',
    turnRunner: { disposeOneSession: vi.fn(async () => undefined), detachIdleCompanionGroup: vi.fn() },
    disposeAllSessions: vi.fn(async () => undefined),
    unregister: vi.fn(),
  };
}

const created: Array<{ record: BotImConnectionRecord; im: ReturnType<typeof fakeTelegram>; orchestrator: ReturnType<typeof fakeOrchestrator> }> = [];
const createdOther: Array<{
  record: BotImConnectionRecord;
  im: ReturnType<typeof fakeWecom> | ReturnType<typeof fakeDingTalk> | ReturnType<typeof fakeDiscord>;
  orchestrator: ReturnType<typeof fakeOrchestrator>;
}> = [];
let connectOutcome = true;
let telegramConflictAfterConnect = false;
let telegramSaveTimesOutOnce = false;

describe('bot im connection runtime', () => {
  // Unit. The companion add IPC starts a transport independently of cold startup.
  // Client mode must reject a normal Telegram add before recording or starting it.
  it('rejects a client-mode companion connection before writing or starting it', async () => {
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:add')!;
    setHostClientMode(true);
    try {
      await expect(handler({}, { botId: 'bot-mia', channel: 'telegram', token: '123456:synthetic_companion_fixture', ownerUserId: '456' }))
        .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(fs.existsSync(path.join(h.root, 'owners', 'owner-a', 'bot-im-connections.json'))).toBe(false);
      expect(listBotImConnections()).toEqual([]);
      expect(h.secrets.size).toBe(0);
      expect(created).toHaveLength(0);
    } finally {
      setHostClientMode(false);
    }
  });

  // Electron IPC 安全规则 §5：新增归档入口不能绕过 sender/payload 校验；旧测试只覆盖连接生命周期。
  // unit：注册真实 handler，以非法 sessionId 作为最小输入，拒绝后无归档写入。
  it('validates archive IPC payload before entering the lane runtime', async () => {
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:archive-lane')!;
    expect(handler).toBeTypeOf('function');
    expect(() => handler({}, { id: 'a1b2c3d4e5f6', sessionId: '../outside' })).toThrow(/INVALID_PARAMS/);
    expect(() => handler({}, { id: 'invalid', sessionId: 'session' })).toThrow(/INVALID_PARAMS/);
    expect(h.archiveCalls).toEqual([]);
  });

  // PR #6959: the real IPC handler must encode storage failures without leaking
  // filesystem paths, while retaining domain/owner errors. Existing coverage
  // only rejects synchronous invalid inputs. Unit: inject failure at archive
  // persistence after real connection/link ownership checks, without Electron.
  it.each([
    { failure: new Error('ARCHIVE_CAPACITY_REACHED'), code: 'PRECONDITION_FAILED', message: 'ARCHIVE_CAPACITY_REACHED' },
    { failure: new Error('OWNER_CHANGED'), code: 'PRECONDITION_FAILED', message: 'OWNER_CHANGED' },
    { failure: new Error("EACCES: permission denied, open '/private/owners/secret/bot-im-connections.json'"), code: 'INTERNAL', message: 'LANE_ARCHIVE_FAILED' },
    { failure: new Error('EPERM: operation not permitted, rename C:\\Users\\private-owner\\bot-im-connections.json'), code: 'INTERNAL', message: 'LANE_ARCHIVE_FAILED' },
  ])('normalizes archive persistence failure to $code ($message)', async ({ failure, code, message }) => {
    const record = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'telegram' });
    await connectionStore.updateBotImConnectionRecord(record.id, { botContextId: '777' });
    laneTesting.setStore({
      listLinks: async () => [{ sessionId: 'session-1', role: 'canonical', routeKey: null }],
      readActivity: vi.fn(),
      readArchiveActivity: vi.fn(async () => ({ messageId: null, hasNewActivity: false })),
    });
    const archive = vi.spyOn(connectionStore, 'archiveBotImTaskRow').mockRejectedValueOnce(failure);
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:archive-lane')!;
    await expect(handler({}, { id: record.id, sessionId: 'session-1' })).rejects.toMatchObject({
      code, message: `[${code}] ${message}`,
    });
    expect(archive).toHaveBeenCalledOnce();
    expect(listBotImConnections()[0]?.archivedTaskRows).toBeUndefined();
  });

  it('preserves the archive IPC not-found error', async () => {
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:archive-lane')!;
    await expect(handler({}, { id: 'a1b2c3d4e5f6', sessionId: 'session-1' })).rejects.toMatchObject({
      code: 'NOT_FOUND', message: '[NOT_FOUND] CONNECTION_NOT_FOUND',
    });
  });

  it('preserves the archive IPC owner-change rejection before persistence', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'telegram' });
    await connectionStore.updateBotImConnectionRecord(record.id, { botContextId: '777' });
    laneTesting.setStore({
      listLinks: async () => {
        h.ownerKey = 'owner-b';
        return [{ sessionId: 'session-1', role: 'canonical', routeKey: null }];
      },
      readActivity: vi.fn(),
      readArchiveActivity: vi.fn(async () => ({ messageId: null, hasNewActivity: false })),
    });
    const archive = vi.spyOn(connectionStore, 'archiveBotImTaskRow');
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:archive-lane')!;
    await expect(handler({}, { id: record.id, sessionId: 'session-1' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] OWNER_CHANGED',
    });
    expect(archive).not.toHaveBeenCalled();
    expect(listBotImConnections()[0]?.archivedTaskRows).toBeUndefined();
  });

  beforeEach(() => {
    h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-im-runtime-'));
    h.secrets.clear();
    h.botStatus = 'active';
    h.archived = [];
    h.archiveCalls = [];
    h.sent = [];
    h.ownerKey = 'owner-a';
    h.beforeTelegramSetConfig = null;
    created.length = 0;
    createdOther.length = 0;
    connectOutcome = true;
    telegramConflictAfterConnect = false;
    telegramSaveTimesOutOnce = false;
    adoptionTesting.reset();
    h.drainWechat.mockClear();
    configureBotImConnectionRuntime({
      removeWechatCompanionBinding: h.drainWechat,
      create: (record) => {
        const prefix = secretKeyPrefixFor(record.id);
        const orchestrator = fakeOrchestrator();
        if (record.channel === 'telegram') {
          const im = fakeTelegram(prefix, { connect: connectOutcome });
          created.push({ record, im, orchestrator });
          return { kind: 'telegram', im: im as never, orchestrator: orchestrator as never };
        }
        const im =
          record.channel === 'wecom'
            ? fakeWecom(prefix, { connect: connectOutcome })
            : record.channel === 'dingtalk'
              ? fakeDingTalk(prefix, { connect: connectOutcome })
              : fakeDiscord(prefix, { connect: connectOutcome });
        createdOther.push({ record, im, orchestrator });
        return { kind: record.channel, im: im as never, orchestrator: orchestrator as never } as never;
      },
      settingsIdentity: () => ({
        telegramToken: h.secrets.get('telegram-bot-token') ?? null,
        feishuAppId: null,
        wecomBotId: h.secrets.get('wecom-bot-id') ?? null,
        dingtalkAppKey: h.secrets.get('dingtalk-bot-app-key') ?? null,
        discordToken: h.secrets.get('discord-bot-token') ?? null,
      }),
      listKnownGroups: async () => [{ chatId: '-1001', chatName: 'Dev Group' }],
    });
  });

  // #6439: persisted connections can fail init and remain in instances. Exercise
  // the real store/start/select lifecycle (unit) instead of a selector replica.
  it('skips failed and ownerless Feishu connections without changing the resolved recipient', async () => {
    const states = [
      { kind: 'error', owner: 'ou_failed' },
      { kind: 'connected', owner: null },
      { kind: 'connected', owner: 'ou_target' },
      { kind: 'connected', owner: 'ou_other' },
    ];
    const records: BotImConnectionRecord[] = [];
    for (let index = 0; index < states.length; index += 1) {
      records.push(await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'feishu' }, { now: () => index }));
    }
    configureBotImConnectionRuntime({
      removeWechatCompanionBinding: h.drainWechat,
      create: (record) => {
        const state = states[records.findIndex((candidate) => candidate.id === record.id)]!;
        return {
          kind: 'feishu',
          im: {
            init: async () => { if (state.kind === 'error') throw new Error('startup failed'); },
            dispose: async () => undefined,
            onStatusChange: () => () => undefined,
            getStatus: () => ({ kind: state.kind }),
            getOwnerOpenId: () => state.owner,
          } as never,
          orchestrator: fakeOrchestrator() as never,
        };
      },
      settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null }),
      listKnownGroups: async () => [],
    });
    await startBotImConnections();
    expect(getBotFeishuTransport('bot-mia')?.getOwnerOpenId()).toBe('ou_target');
    states[2]!.kind = 'error';
    // A later tool phase must not retry a resolved target through another owner.
    expect(getBotFeishuTransport('bot-mia', 'ou_target')).toBeNull();
    expect(getBotFeishuTransport('unrelated-bot')).toBeNull();
    await stopBotImConnections();
    expect(getBotFeishuTransport('bot-mia')).toBeNull();
  });

  // Startup used to await each connection in turn, so one unreachable transport
  // delayed every later connection. Minimal failing input: the first record's init never settles.
  it('starts every recorded connection without waiting for a stalled one', async () => {
    await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'feishu' }, { now: () => 1 });
    await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'feishu' }, { now: () => 2 });
    const stalledId = listBotImConnections()[0]!.id;
    let releaseStalled!: () => void;
    const connected = new Set<string>();
    configureBotImConnectionRuntime({
      removeWechatCompanionBinding: h.drainWechat,
      create: (record) => ({
        kind: 'feishu',
        im: {
          init: () => record.id === stalledId
            ? new Promise<void>((resolve) => { releaseStalled = resolve; })
            : (connected.add(record.id), Promise.resolve()),
          dispose: async () => undefined,
          onStatusChange: () => () => undefined,
          getStatus: () => ({ kind: connected.has(record.id) ? 'connected' : 'connecting' }),
          getOwnerOpenId: () => 'ou_owner',
        } as never,
        orchestrator: fakeOrchestrator() as never,
      }),
      settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null }),
      listKnownGroups: async () => [],
    });
    const starting = startBotImConnections();
    await vi.waitFor(() => expect(getBotFeishuTransport('bot-mia')).not.toBeNull());
    expect(connected.size).toBe(1);
    releaseStalled();
    await starting;
    expect(__testing.instances.size).toBe(2);
    await stopBotImConnections();
  });

  it('lists known groups with their per-connection activation and toggles it live', async () => {
    const added = await addBotImConnection({
      botId: 'bot-mia',
      channel: 'telegram',
      token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
      ownerUserId: '42',
    });
    const id = added.connection.id;
    expect((await listBotImConnectionGroups(id)).groups).toEqual([
      { chatId: '-1001', chatName: 'Dev Group', activation: 'mention' },
    ]);
    const on = await setBotImConnectionGroupMode(id, '-1001', 'always');
    expect(on.groups[0]?.activation).toBe('always');
    // 传输层的行为 getter 读的是记录正本: 这里立刻能看到, 不需要重启实例。
    expect(listBotImConnections()[0]?.groupActivation).toEqual({ '-1001': 'always' });
    expect(__testing.instances.get(id)?.record.groupActivation).toEqual({ '-1001': 'always' });
    const off = await setBotImConnectionGroupMode(id, '-1001', 'mention');
    expect(off.groups[0]?.activation).toBe('mention');
    expect(listBotImConnections()[0]?.groupActivation).toBeUndefined();
  });

  it('keeps each Discord connection\'s channel allowlist separate, closed by default, and only for Discord connections', async () => {
    const guild = '200000000000000001';
    const channel = '300000000000000001';
    const mia = await addBotImConnection({ botId: 'bot-mia', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' });
    const zed = await addBotImConnection({ botId: 'bot-zed', channel: 'discord', token: 'MTAw.other.token', ownerUserId: '123456789012345679' });
    const telegram = await addBotImConnection({
      botId: 'bot-mia', channel: 'telegram', token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef', ownerUserId: '42',
    });

    // 存量 / 新连接：没有字段 = 不开放任何频道。
    expect(listBotImDiscordChannels(mia.connection.id)).toMatchObject({
      connectionId: mia.connection.id, online: true, access: { channels: [] },
      guilds: [{ id: guild, channels: [{ id: channel, permissions: { send: true } }] }],
    });

    const saved = await setBotImDiscordChannelAccess(mia.connection.id, {
      channels: [{ guildId: guild, channelId: channel, allowMembers: true }, { guildId: 'junk', channelId: channel }],
    });
    expect(saved.access).toEqual({ channels: [{ guildId: guild, channelId: channel, allowMembers: true }] });
    // 传输层的白名单 getter 读的是连接记录正本；运行中的实例记录同步更新，另一条连接不受影响。
    expect(connectionStore.readBotImConnection(mia.connection.id)?.discordChannelAccess).toEqual(saved.access);
    expect(__testing.instances.get(mia.connection.id)?.record.discordChannelAccess).toEqual(saved.access);
    expect(listBotImDiscordChannels(zed.connection.id).access).toEqual({ channels: [] });

    // 服务器级设置与白名单形状版本：旧电脑读不到 accessVersion，远程页据此拒绝编辑。
    const guildLevel = await setBotImDiscordChannelAccess(mia.connection.id, {
      channels: [],
      guilds: [{ guildId: guild, enabled: true, mode: 'all', allowMembers: true }],
    });
    expect(guildLevel).toMatchObject({ accessVersion: 2, access: { guilds: [{ guildId: guild, mode: 'all', allowMembers: true }] } });

    // 清空白名单后字段不落盘。
    await setBotImDiscordChannelAccess(mia.connection.id, { channels: [] });
    expect(connectionStore.readBotImConnection(mia.connection.id)?.discordChannelAccess).toBeUndefined();

    // 其它渠道的连接、不存在的连接都不能写 / 读。
    await expect(setBotImDiscordChannelAccess(telegram.connection.id, { channels: [{ guildId: guild, channelId: channel }] }))
      .rejects.toThrow(/NOT_FOUND/);
    expect(() => listBotImDiscordChannels(telegram.connection.id)).toThrow(/NOT_FOUND/);
    expect(connectionStore.readBotImConnection(telegram.connection.id)?.discordChannelAccess).toBeUndefined();

    // 删除连接后白名单随记录一起消失。
    await setBotImDiscordChannelAccess(zed.connection.id, { channels: [{ guildId: guild, channelId: channel }] });
    await removeBotImConnection(zed.connection.id);
    expect(connectionStore.readBotImConnection(zed.connection.id)).toBeNull();
    expect(() => listBotImDiscordChannels(zed.connection.id)).toThrow(/NOT_FOUND/);
  });

  // Runtime acceptance found both IPC and stored settings restricted to numeric Telegram IDs.
  // Tier 1: real IPC + settings persistence must retain an actual BlueBubbles group identifier.
  it('persists an iMessage group mode through the settings IPC', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'imessage' });
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:set-group-activation')!;
    const chatId = 'any;+;acceptance-group';
    await handler({}, { id: record.id, chatId, mode: 'always' });
    expect(connectionStore.readBotImConnection(record.id)?.groupActivation).toEqual({ [chatId]: 'always' });
    await handler({}, { id: record.id, chatId, mode: 'mention' });
    expect(connectionStore.readBotImConnection(record.id)?.groupActivation).toBeUndefined();
    expect(() => handler({}, { id: record.id, chatId: 'any;-;private', mode: 'always' })).toThrow(/INVALID_PARAMS/);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    laneTesting.setStore(null);
    await stopBotImConnections();
    fs.rmSync(h.root, { recursive: true, force: true });
  });

  // Tier 1, #9250/r4506188541: use the production add/rollback, transport and
  // journal. Existing fake transports cannot expose a 202 during first connect.
  it.each(['input-failure', 'connect-failure', 'group-handoff'])('handles iMessage first-add %s without losing durable ingress', async scenario => {
    const chat = { guid: scenario === 'group-handoff' ? 'any;+;selected' : 'any;-;owner@example.test', displayName: 'Test group', participants: [{ address: 'owner@example.test', service: 'iMessage' }] };
    const other = { ...chat, guid: 'any;+;unchanged', displayName: 'Another group' };
    const deliveries: string[] = [];
    let rejectCallback = false;
    let callback = '', available = false, now = 1000;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const send = (data: unknown) => res.end(JSON.stringify({ status: 200, data }));
      if (url.pathname.endsWith('/server/info')) {
        if (scenario === 'connect-failure') { res.writeHead(401).end(); return; }
        send({ server_version: '1.9.9' }); return;
      }
      if (url.pathname.startsWith('/api/v1/chat/')) { send(decodeURIComponent(url.pathname).endsWith(other.guid) ? other : chat); return; }
      if (url.pathname === '/api/v1/webhook') {
        if (rejectCallback) { res.writeHead(400).end(); return; }
        if (req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          callback = JSON.parse(Buffer.concat(chunks).toString()).url;
          expect((await fetch(callback, { method: 'POST', body: JSON.stringify({ type: 'new-message', data: { guid: 'first-add-message' } }) })).status).toBe(202);
          send(null); return;
        }
        send([{ id: 1, url: callback, events: ['new-message'] }]); return;
      }
      if (url.pathname.startsWith('/api/v1/webhook/')) { send(null); return; }
      if (url.pathname === '/api/v1/message/query') { send([]); return; }
      if (url.pathname.startsWith('/api/v1/message/')) {
        if (!available) { res.writeHead(503).end(); return; }
        send({ guid: url.pathname.split('/').at(-1), text: '@Cindy first work', dateCreated: now + 1, isFromMe: false,
          chats: [chat], handle: { address: 'owner@example.test', service: 'iMessage' } }); return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let transport!: BlueBubblesIM;
    let storage!: ReturnType<typeof blueBubblesStateStorage>;
    const host: IMHost = {
      secrets: { read: key => h.secrets.get(key) ?? null, write: (key, value) => { h.secrets.set(key, value); return true; },
        readResult: key => h.secrets.has(key) ? { kind: 'value', value: h.secrets.get(key)! } : { kind: 'missing' },
        remove: key => { h.secrets.delete(key); }, isAvailable: () => true },
      ipc: { handle() {}, broadcast() {}, throwIpcError(_code, message): never { throw new Error(message); } },
      paths: { feishuMediaDir: h.root }, httpPostForm: async () => ({ status: 200, body: {} }),
    };
    configureBotImConnectionRuntime({
      removeWechatCompanionBinding: h.drainWechat,
      create: record => {
        storage = blueBubblesStateStorage(record.id);
        transport = new BlueBubblesIM(host, { secretPrefix: secretKeyPrefixFor(record.id), storage,
          contextId: () => connectionStore.readBotImConnection(record.id)?.botContextId ?? null,
          receiver: () => new LocalWebhookReceiver('127.0.0.1', 0), resolvePeers: async () => ['127.0.0.1'], now: () => now });
        transport.onMessage(event => { deliveries.push(event.messageId); event.delivery!.awaitPersistence(); event.delivery!.accept(); });
        // Lane ownership follows the group route, as the real iMessage adapter does.
        const adapter = { connectedChatForLane: (bot: string, routeKey: string) => routeKey === `lane:${chat.guid}`
          && (connectionStore.readBotImConnection(record.id)?.iMessageGroupRoutes?.[chat.guid]?.botId ?? record.botId) === bot
          ? chat.guid : undefined };
        return { kind: 'imessage', im: transport, orchestrator: { ...fakeOrchestrator(), adapter } as never };
      },
      settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null }),
      listKnownGroups: async () => [],
    });
    try {
      const adding = addBotImConnection({ botId: 'bot-mia', channel: 'imessage', serverUrl: origin,
        password: 'test-only', ownerAddress: 'owner@example.test', chatGuids: scenario === 'group-handoff' ? [chat.guid, other.guid] : [chat.guid], listenHost: '127.0.0.1', listenPort: 18747 });
      if (scenario === 'connect-failure') {
        await expect(adding).rejects.toThrow(/CONNECT_FAILED/);
        expect(listBotImConnections()).toEqual([]);
        expect(h.secrets.size).toBe(0);
      } else {
        const result = await adding;
        expect(listBotImConnections().map(row => row.id)).toEqual([result.connection.id]);
        expect(h.secrets.get(`${secretKeyPrefixFor(result.connection.id)}bluebubbles-password`)).toBe('test-only');
        expect(storage.read()!.inbox['first-add-message'].state).toBe('pending');
        expect(transport.getStatus().kind).toBe('error');
        available = true; now += 30_000;
        await transport.reconcile();
        expect(storage.read()!.inbox['first-add-message'].state).toBe('accepted');
        expect(transport.getStatus().kind).toBe('connected');
        expect(listBotImConnections()[0]?.id).toBe(result.connection.id);
        expect(listBotImConnections()[0]?.botContextId).toBe(`imessage-${result.connection.id}`);
        if (scenario === 'group-handoff') {
          // Tier 1: the same live receiver must stay usable across callback rejection and a group-only handoff.
          const grant = vi.fn(async () => true);
          const apply = (bot: string, request: Parameters<typeof configureTeammateIMessageGroup>[1]) =>
            configureTeammateIMessageGroup(bot, request, () => {}, grant);
          const [before] = await apply('bot-new', { action: 'inspect', group: 'Test group' });
          const request = { action: 'apply' as const, group: before.group, connectionRef: before.connectionRef,
            revision: before.revision, replyMode: 'always' as const };
          const notify = (guid: string) => fetch(callback, { method: 'POST', body: JSON.stringify({ type: 'new-message', data: { guid } }) });
          rejectCallback = true;
          await expect(apply('bot-new', request)).rejects.toThrow('CALLBACK_BLUEBUBBLES_HTTP_400');
          expect(await apply('bot-mia', { action: 'inspect', group: chat.guid })).toMatchObject([{ assignedToSelf: true }]);
          await notify('before-switch');
          await vi.waitFor(() => expect(deliveries).toContain('before-switch'));
          expect(grant).not.toHaveBeenCalled();
          rejectCallback = false;
          grant.mockResolvedValueOnce(false);
          await expect(apply('bot-new', request)).rejects.toThrow('GROUP_ACCESS_NOT_GRANTED');
          expect(await apply('bot-mia', { action: 'inspect', group: chat.guid })).toMatchObject([{ assignedToSelf: true }]);
          const after = await apply('bot-new', request);
          expect(after).toMatchObject([{ assignedToSelf: true, replyMode: 'always' }]);
          expect(await apply('bot-new', request)).toEqual(after);
          expect(grant).toHaveBeenCalledTimes(2);
          expect(connectionStore.readBotImConnection(result.connection.id)?.groupActivation?.[chat.guid]).toBeUndefined();
          expect((await listBotImConnectionGroups(result.connection.id)).groups).toContainEqual({
            chatId: chat.guid, chatName: 'Test group', activation: 'always',
          });
          expect(await apply('bot-mia', { action: 'inspect', group: other.guid })).toMatchObject([{ assignedToSelf: true }]);
          await expect(apply('bot-mia', request)).rejects.toThrow('GROUP_ROUTE_CHANGED');
          await notify('after-switch');
          await notify('after-switch');
          await vi.waitFor(() => expect(deliveries.filter(id => id === 'after-switch')).toHaveLength(1));
          // Review (#12143): the handed-over group stays on bot-mia's connection; bot-new's lane still
          // resolves to it (for owner input in Cindy and scheduled runs), and bot-mia's no longer does.
          expect(getBotIMessageLaneTarget('bot-new', `lane:${chat.guid}`)?.chat).toBe(chat.guid);
          expect(getBotIMessageLaneTarget('bot-mia', `lane:${chat.guid}`)).toBeNull();
          return;
        }
        // Tier 1, PR #10241/r4552139485: simulate a pre-edit legacy connection
        // whose persisted identity is the hash of A; editing A -> B must retain it.
        const legacyContextId = createHash('sha256').update(origin).digest('hex').slice(0, 24);
        await connectionStore.updateBotImConnectionRecord(result.connection.id, { botContextId: legacyContextId });
        const config = getBotIMessageConfig(result.connection.id);
        expect(config).not.toHaveProperty('password');
        const updated = await updateBotIMessageConfig(result.connection.id, { ...config, serverUrl: origin.replace('127.0.0.1', 'localhost'), password: '', listenPort: 18748 });
        expect(updated.connections[0]?.id).toBe(result.connection.id);
        expect(updated.connections[0]?.botId).toBe('bot-mia');
        expect(getBotIMessageConfig(result.connection.id).listenPort).toBe(18748);
        expect(h.secrets.get(`${secretKeyPrefixFor(result.connection.id)}bluebubbles-password`)).toBe('test-only');
        expect(storage.read()!.inbox['first-add-message'].state).toBe('accepted');
        await expect(updateBotIMessageConfig(result.connection.id, { ...config, listenPort: 1 })).rejects.toThrow(/INVALID_PARAMS/);
        expect(getBotIMessageConfig(result.connection.id).listenPort).toBe(18748);
        expect(h.archiveCalls).toEqual([]);
        expect(updated.connections[0]?.botContextId).toBe(legacyContextId);
        // Re-adding A for another companion must not reuse the legacy lane prefix.
        const originalTransport = transport;
        const second = await addBotImConnection({ botId: 'bot-other', channel: 'imessage', ...config, password: 'test-only' });
        expect(second.connection.botContextId).toBe(`imessage-${second.connection.id}`);
        expect(second.connection.botContextId).not.toBe(legacyContextId);
        await removeBotImConnection(second.connection.id);
        expect(h.archiveCalls).toEqual([{ routeKeyPrefix: companionConnectionRouteKeyPrefix('imessage', second.connection.botContextId!) }]);
        expect(connectionStore.readBotImConnection(result.connection.id)?.botContextId).toBe(legacyContextId);
        expect(originalTransport.getStatus().kind).toBe('connected');
        // Reopen the retained connection from disk, preserving its existing identity.
        await stopBotImConnections();
        await startBotImConnections();
        expect(transport.botContextId).toBe(legacyContextId);
        expect(transport.getStatus().kind).toBe('connected');
      }
    } finally {
      await stopBotImConnections();
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('adds a Telegram connection, hands the credentials to its own transport and records the platform id', async () => {
    const result = await addBotImConnection({
      botId: 'bot-mia',
      channel: 'telegram',
      token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      ownerUserId: '4242',
    });
    expect(created).toHaveLength(1);
    const prefix = secretKeyPrefixFor(result.connection.id);
    expect(created[0]!.im.setConfig).toHaveBeenCalledWith({ token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    expect(h.secrets.get(`${prefix}telegram-bot-token`)).toBe('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    expect(h.secrets.has('telegram-bot-token')).toBe(false);
    expect(result.connection).toMatchObject({
      botId: 'bot-mia',
      channel: 'telegram',
      botContextId: '777',
      status: { kind: 'connected', appId: '777' },
      identity: { username: 'mia_bot', ownerUserId: '4242' },
    });
    expect(listBotImConnections()[0]?.botContextId).toBe('777');
    expect(h.sent.some((item) => item.channel === 'botImConnection:changed')).toBe(true);
    expect(__testing.instances.size).toBe(1);
  });

  it('skips a queued add whose caller became stale before it ran', async () => {
    await expect(
      addBotImConnection(
        { botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' },
        { shouldProceed: () => false },
      ),
    ).rejects.toThrow(/CANCELLED/);
    // 没有记录、没有实例、也没有把凭证交给传输层。
    expect(created).toHaveLength(0);
    expect(listBotImConnections()).toHaveLength(0);
    expect(__testing.instances.size).toBe(0);
  });

  it('rolls the whole connection back when the transport cannot connect', async () => {
    connectOutcome = false;
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' }),
    ).rejects.toThrow(/CONNECT_FAILED: auth: Unauthorized/);
    expect(listBotImConnections()).toEqual([]);
    expect([...h.secrets.keys()]).toEqual([]);
    expect(created[0]!.im.dispose).toHaveBeenCalled();
    expect(created[0]!.orchestrator.unregister).toHaveBeenCalled();
    expect(__testing.instances.size).toBe(0);
  });

  // Maintainer review on #11994: a timed-out handshake is reported with the stable `timeout`
  // reason the add dialog keys on, leaves no record or key behind, and the very same input
  // then connects without re-entering anything.
  it('reports a timed-out add as `timeout` and lets the identical input connect next time', async () => {
    const input = { botId: 'bot-mia', channel: 'telegram' as const, token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' };
    telegramSaveTimesOutOnce = true;
    await expect(addBotImConnection(input)).rejects.toThrow(/CONNECT_FAILED: timeout$/);
    expect(listBotImConnections()).toEqual([]);
    expect([...h.secrets.keys()]).toEqual([]);

    const added = await addBotImConnection(input);
    expect(added.connection.status).toEqual({ kind: 'connected', appId: '777' });
    expect(listBotImConnections()).toHaveLength(1);
  });

  it('refuses an inactive teammate and a token already used by the settings-page bot', async () => {
    h.botStatus = 'paused';
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' }),
    ).rejects.toThrow(/BOT_INACTIVE/);
    h.botStatus = null;
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' }),
    ).rejects.toThrow(/BOT_NOT_FOUND/);
    h.botStatus = 'active';
    h.secrets.set('telegram-bot-token', '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' }),
    ).rejects.toThrow(/TOKEN_IN_USE/);
    expect(created).toHaveLength(0);
    expect(listBotImConnections()).toEqual([]);
  });

  // 回归(PR #6289 review): 查重读的凭证要到 setConfig 才落盘, 两次并发添加(另一个窗口 / 并发导入)
  // 之前都能通过查重, 给同一个 bot 建出两条连接。
  it('serializes concurrent adds of the same bot: the second one sees the first and is refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.beforeTelegramSetConfig = () => gate;
    const input = { botId: 'bot-mia', channel: 'telegram' as const, token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' };
    const first = addBotImConnection(input);
    const second = addBotImConnection(input);
    await vi.waitFor(() => expect(created[0]?.im.setConfig).toHaveBeenCalled(), { interval: 5 });
    release();
    await expect(first).resolves.toMatchObject({ connection: { botId: 'bot-mia', channel: 'telegram' } });
    await expect(second).rejects.toThrow(/TOKEN_IN_USE/);
    expect(created).toHaveLength(1);
    expect(listBotImConnections()).toHaveLength(1);
    // 失败不断链: 之后的添加照常排队执行。
    await expect(addBotImConnection({ ...input, token: '2:ABCDEFGHIJKLMNOPQRSTUVWXYZ' })).resolves.toBeTruthy();
  });

  it('removes a connection: archives its lanes, disconnects, purges credentials and unregisters', async () => {
    const added = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    h.archived = ['lane-1', 'lane-2'];
    const removed = await removeBotImConnection(added.connection.id);
    expect(h.archiveCalls).toEqual([{ routeKeyPrefix: 'im:telegram:777:' }]);
    expect(removed.archivedSessionIds).toEqual(['lane-1', 'lane-2']);
    const inst = created[0]!;
    expect(inst.orchestrator.turnRunner.disposeOneSession).toHaveBeenCalledTimes(2);
    expect(inst.im.disconnect).toHaveBeenCalled();
    expect(inst.im.dispose).toHaveBeenCalled();
    expect(inst.orchestrator.unregister).toHaveBeenCalled();
    expect([...h.secrets.keys()]).toEqual([]);
    expect(listBotImConnections()).toEqual([]);
    expect(removed.connections).toEqual([]);
  });

  // Tier 1, PR #10241/r4557400252: real edit/add entries and the import profile
  // lock must make progress in lock -> queue order, without timer-based sleeps.
  it('does not hold the connection queue while waiting for an import profile lock', async () => {
    const record = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'imessage' });
    const config = { serverUrl: 'http://127.0.0.1:1234', ownerAddress: 'owner@example.test',
      chatGuids: ['any;-;owner@example.test'], listenHost: '127.0.0.1', listenPort: 18747 };
    h.secrets.set(`${secretKeyPrefixFor(record.id)}bluebubbles-config`, JSON.stringify(config));
    let release!: () => void, entered!: () => void;
    const locked = new Promise<void>(resolve => { entered = resolve; });
    const resumeImport = new Promise<void>(resolve => { release = resolve; });
    const importing = withBotProfileLocks(['bot-mia'], async () => {
      entered();
      await resumeImport;
      return addBotImConnection({ botId: 'bot-mia', channel: 'telegram',
        token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    });
    await locked;
    // Invalid input is sufficient: validation must still run after the lock and
    // queue, and the failed edit must not poison either one for later connections.
    const editing = expect(updateBotIMessageConfig(record.id, { ...config, listenPort: 1 })).rejects.toThrow('BLUEBUBBLES_INVALID_CONFIG');
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const [imported] = await Promise.all([importing, editing]);
    expect(imported.connection.botId).toBe('bot-mia');
    const next = await addBotImConnection({ botId: 'bot-other', channel: 'telegram',
      token: '654321:ZYXWVUTSRQPONMLKJIHGFEDCBA', ownerUserId: '4242' });
    expect(next.connection.botId).toBe('bot-other');
  });

  // #6492 r4318509719, unit: existing cleanup tests miss an initially unbound
  // teammate being deleted during transport drain. Use the real binding/store
  // entry and the same profile lock as botLifecycleService, with controlled gates.
  it('does not resurrect a deleted teammate when its first WeChat binding is draining', async () => {
    let release!: () => void;
    let entered!: () => void;
    const draining = new Promise<void>((resolve) => { entered = resolve; });
    const drained = new Promise<void>((resolve) => { release = resolve; });
    const binding = setWechatCompanionBinding('bot-mia', async (commit) => {
      entered();
      await drained;
      commit();
    });
    await draining;
    const deletion = withBotProfileLocks(['bot-mia'], async () => {
      h.botStatus = 'deleting';
      await removeBotImConnectionsForBot('bot-mia');
      h.botStatus = null;
    });
    // Run until deletion either completes or waits on the binding's profile lock.
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([binding, deletion]);
    expect(readWechatChannelSettings().companionBotId).toBeUndefined();
    const apply = vi.fn(async (commit: () => void) => { commit(); });
    await expect(setWechatCompanionBinding('bot-mia', apply)).rejects.toThrow('BOT_INACTIVE');
    expect(apply).not.toHaveBeenCalled();
    // A different active teammate can claim the shared connection afterwards.
    h.botStatus = 'active';
    await setWechatCompanionBinding('bot-other', apply);
    expect(readWechatChannelSettings().companionBotId).toBe('bot-other');
  });

  // Regression #6492: a WeChat-only teammate has no connection-store records.
  // unit tier: real deletion cleanup and settings store; keep shared auth and unrelated owners.
  it('clears only the deleted teammate’s WeChat assignment and broadcasts without removing authorization', async () => {
    writeWechatWorkingDir(h.root);
    writeWechatCompanionBinding('bot-mia');
    h.secrets.set('wechat_credentials_test', 'retained-test-credential');
    h.secrets.set('wechat_data_key_v1', 'retained-test-key');
    const before = readWechatChannelSettings();
    const secrets = new Map(h.secrets);
    await removeBotImConnectionsForBot('bot-other');
    expect(readWechatChannelSettings()).toEqual(before);
    expect(h.sent).toEqual([]);

    h.drainWechat.mockRejectedValueOnce(new Error('DRAIN_FAILED'));
    await expect(removeBotImConnectionsForBot('bot-mia')).rejects.toThrow('DRAIN_FAILED');
    expect(readWechatChannelSettings()).toEqual(before);
    expect(h.sent).toEqual([]);
    await removeBotImConnectionsForBot('bot-mia');
    expect(h.drainWechat).toHaveBeenCalledTimes(2);
    expect(readWechatChannelSettings()).toEqual({ version: 1, workingDir: before.workingDir, workingDirAvailable: true });
    expect(h.secrets).toEqual(secrets);
    expect(h.sent).toEqual([{ channel: 'wechatBot:channel-settings-changed', payload: readWechatChannelSettings() }]);
  });

  // Owner recall must discover only the selected teammate's persisted connections,
  // including disconnected ones, without changing the settings page's all-bot view.
  it('projects only the requested teammate connections after transports stop', async () => {
    const a = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await addBotImConnection({ botId: 'bot-other', channel: 'telegram', token: '2:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    expect(buildBotImConnectionListPayload('bot-mia').connections.map(r => r.id)).toEqual([a.connection.id]);
    expect(buildBotImConnectionListPayload('absent').connections).toEqual([]);
    expect(buildBotImConnectionListPayload().connections).toHaveLength(2);
  });

  it('starts recorded connections on login, keeps records across stop, and drops them with the teammate', async () => {
    const a = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    expect(__testing.instances.size).toBe(0);
    expect(listBotImConnections().map((r) => r.id)).toEqual([a.connection.id]);
    expect(h.secrets.has(`${secretKeyPrefixFor(a.connection.id)}telegram-bot-token`)).toBe(true);

    await startBotImConnections();
    expect(__testing.instances.size).toBe(1);
    expect(created.at(-1)!.im.init).toHaveBeenCalled();
    expect(__testing.toView(listBotImConnections()[0]!).status).toEqual({ kind: 'connected', appId: '777' });

    await removeBotImConnectionsForBot('bot-mia');
    expect(listBotImConnections()).toEqual([]);
    expect(__testing.instances.size).toBe(0);
  });

  // #14801 review: 设置页那份 dingtalkIm 单例的中止覆盖不到伙伴连接自己的传输层,
  // 账号换代时在途下载不会被中止, 串行账号作用域要等它跑完。
  it('aborts inbound downloads of live companion DingTalk transports', async () => {
    await addBotImConnection({ botId: 'bot-mia', channel: 'dingtalk', appKey: 'ding-key', appSecret: 'ding-secret' });
    const dingIm = createdOther.find((item) => item.record.channel === 'dingtalk')?.im as
      | ReturnType<typeof fakeDingTalk>
      | undefined;
    expect(dingIm).toBeDefined();

    abortBotImInboundDownloads();

    expect(dingIm?.abortInboundDownloads).toHaveBeenCalledTimes(1);
  });

  it('adds WeCom, DingTalk and Discord connections through their own transports and records each routing identity', async () => {
    const wecom = await addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' });
    const dingtalk = await addBotImConnection({ botId: 'bot-mia', channel: 'dingtalk', appKey: 'ding-key', appSecret: 'ding-secret' });
    const discord = await addBotImConnection({ botId: 'bot-mia', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' });
    expect(createdOther.map((item) => item.record.channel)).toEqual(['wecom', 'dingtalk', 'discord']);
    const [wecomIm, dingIm, discordIm] = createdOther.map((item) => item.im) as [
      ReturnType<typeof fakeWecom>,
      ReturnType<typeof fakeDingTalk>,
      ReturnType<typeof fakeDiscord>,
    ];
    expect(wecomIm.setConfig).toHaveBeenCalledWith({ botId: 'wb-1', secret: 's3cret' });
    expect(dingIm.saveCredentials).toHaveBeenCalledWith({ appKey: 'ding-key', appSecret: 'ding-secret' });
    expect(discordIm.setConfig).toHaveBeenCalledWith({ token: 'MTAw.discord.token', ownerUserId: '123456789012345678' });
    // 凭证只在各自前缀下, 设置页那份键名不受影响。
    expect(h.secrets.get(`${secretKeyPrefixFor(wecom.connection.id)}wecom-bot-id`)).toBe('wb-1');
    expect(h.secrets.has('wecom-bot-id')).toBe(false);
    expect(h.secrets.has('dingtalk-bot-app-key')).toBe(false);
    expect(h.secrets.has('discord-bot-token')).toBe(false);
    // 异步建连的企业微信等到了终态再记身份; Discord 记应用 id 而不是展示用的 bot 标签。
    expect(wecom.connection).toMatchObject({ channel: 'wecom', botContextId: 'wb-1', status: { kind: 'connected' } });
    expect(dingtalk.connection).toMatchObject({ channel: 'dingtalk', botContextId: 'ding-key', status: { kind: 'connected' } });
    expect(discord.connection).toMatchObject({
      channel: 'discord',
      botContextId: '9001',
      status: { kind: 'connected', appId: 'Mia#1234' },
      identity: { username: 'Mia#1234', ownerUserId: '123456789012345678' },
    });
    expect(listBotImConnections().map((r) => r.botContextId)).toEqual(['wb-1', 'ding-key', '9001']);
  });

  it('rolls back WeCom / DingTalk / Discord connections that fail to connect, leaving no record or key', async () => {
    connectOutcome = false;
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' }),
    ).rejects.toThrow(/CONNECT_FAILED: bad secret/);
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'dingtalk', appKey: 'ding-key', appSecret: 'ding-secret' }),
    ).rejects.toThrow(/CONNECT_FAILED: DINGTALK_CONNECT_FAILED/);
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' }),
    ).rejects.toThrow(/CONNECT_FAILED: auth: Invalid token/);
    expect(listBotImConnections()).toEqual([]);
    expect([...h.secrets.keys()]).toEqual([]);
    expect(createdOther).toHaveLength(3);
    for (const item of createdOther) {
      expect(item.im.dispose).toHaveBeenCalled();
      expect(item.orchestrator.unregister).toHaveBeenCalled();
    }
    expect(__testing.instances.size).toBe(0);
  });

  it('refuses a WeCom bot, DingTalk app or Discord token already used by the settings-page bot or another teammate', async () => {
    h.secrets.set('wecom-bot-id', 'wb-1');
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' }),
    ).rejects.toThrow(/APP_IN_USE/);
    h.secrets.set('dingtalk-bot-app-key', 'ding-key');
    await expect(
      addBotImConnection({ botId: 'bot-mia', channel: 'dingtalk', appKey: 'ding-key', appSecret: 'x' }),
    ).rejects.toThrow(/APP_IN_USE/);
    await addBotImConnection({ botId: 'bot-mia', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' });
    await expect(
      addBotImConnection({ botId: 'bot-lizi', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' }),
    ).rejects.toThrow(/TOKEN_IN_USE/);
    expect(listBotImConnections()).toHaveLength(1);
  });

  it('removes Discord via disconnect and WeCom via clearCredentials, purging only their own keys', async () => {
    const wecom = await addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' });
    const discord = await addBotImConnection({ botId: 'bot-mia', channel: 'discord', token: 'MTAw.discord.token', ownerUserId: '123456789012345678' });
    h.secrets.set(`${secretKeyPrefixFor(wecom.connection.id)}wecom-owner-user-id`, 'zhangsan');
    await removeBotImConnection(discord.connection.id);
    expect(h.archiveCalls.at(-1)).toEqual({ routeKeyPrefix: 'im:discord:9001:' });
    expect((createdOther[1]!.im as ReturnType<typeof fakeDiscord>).disconnect).toHaveBeenCalled();
    expect([...h.secrets.keys()].some((key) => key.includes('discord'))).toBe(false);
    expect(h.secrets.get(`${secretKeyPrefixFor(wecom.connection.id)}wecom-bot-id`)).toBe('wb-1');
    await removeBotImConnection(wecom.connection.id);
    expect(h.archiveCalls.at(-1)).toEqual({ routeKeyPrefix: 'im:wecom:wb-1:' });
    expect((createdOther[0]!.im as ReturnType<typeof fakeWecom>).clearCredentials).toHaveBeenCalled();
    expect([...h.secrets.keys()]).toEqual([]);
    expect(listBotImConnections()).toEqual([]);
  });
  it('rejects a Telegram bot whose token another process starts polling right after connecting', async () => {
    telegramConflictAfterConnect = true;
    await expect(
      addBotImConnection(
        { botId: 'bot-mia', channel: 'telegram', token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '42' },
        { rejectConflictWithinMs: 50 },
      ),
    ).rejects.toThrow(/CONNECT_FAILED: conflict/);
    expect(listBotImConnections()).toEqual([]);
    expect([...h.secrets.keys()]).toEqual([]);
  });

  describe('moving the settings-page bot to a teammate', () => {
    function personalTransports() {
      const make = (): PersonalBotTransport & Record<'stop' | 'start' | 'clear', ReturnType<typeof vi.fn>> => ({
        identity: () => '@mia_bot',
        stop: vi.fn(async () => undefined),
        start: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      });
      const personal = { telegram: make(), feishu: make(), wecom: make(), dingtalk: make(), discord: make() };
      configureBotImPersonalAdoption({
        isReady: () => true,
        personal,
        telegramGroupActivation: () => ({ '-1001': 'always', '-1002': 'mention' }),
      });
      return personal;
    }

    it('moves Telegram with its owner and group activation, then empties the personal bot', async () => {
      const personal = personalTransports();
      h.secrets.set('telegram-bot-token', '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      h.secrets.set('telegram-owner-user-id', '42');
      const result = await adoptPersonalBot({ botId: 'bot-mia', channel: 'telegram' });
      const prefix = secretKeyPrefixFor(result.connection.id);
      expect(personal.telegram.stop.mock.invocationCallOrder[0]).toBeLessThan(created[0]!.im.setConfig.mock.invocationCallOrder[0]!);
      expect(created[0]!.im.setConfig).toHaveBeenCalledWith({ token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '42' });
      expect(listBotImConnections()[0]?.groupActivation).toEqual({ '-1001': 'always' });
      expect(h.secrets.has('telegram-bot-token')).toBe(false);
      expect(h.secrets.has('telegram-owner-user-id')).toBe(false);
      expect(h.secrets.get(`${prefix}telegram-bot-token`)).toBe('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      expect(personal.telegram.clear).toHaveBeenCalledOnce();
      expect(personal.telegram.start).not.toHaveBeenCalled();
    });

    it('restores and restarts the personal bot when the teammate connection cannot connect', async () => {
      const personal = personalTransports();
      connectOutcome = false;
      h.secrets.set('telegram-bot-token', '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      h.secrets.set('telegram-owner-user-id', '42');
      const before = new Map(h.secrets);
      // Whatever the stop did to the stored keys, a failed move puts them back as they were.
      personal.telegram.stop.mockImplementation(async () => {
        h.secrets.delete('telegram-owner-user-id');
      });
      await expect(adoptPersonalBot({ botId: 'bot-mia', channel: 'telegram' })).rejects.toThrow(/CONNECT_FAILED/);
      expect(new Map(h.secrets)).toEqual(before);
      expect(personal.telegram.start).toHaveBeenCalledOnce();
      expect(personal.telegram.clear).not.toHaveBeenCalled();
      expect(listBotImConnections()).toEqual([]);
    });

    // 回归(PR #6289 review): 安全存储按当前数据所有者现取, 建连期间切了账号的话, 成功分支会删掉
    // 新账号的个人 bot 凭证, 失败分支会把旧账号的快照写进新账号。
    it('leaves the personal bot alone when the account changes while the teammate connection is being added', async () => {
      for (const connect of [true, false]) {
        const personal = personalTransports();
        connectOutcome = connect;
        h.secrets.clear();
        h.ownerKey = 'owner-a';
        h.secrets.set('telegram-bot-token', '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
        h.secrets.set('telegram-owner-user-id', '42');
        personal.telegram.stop.mockImplementation(async () => {
          h.secrets.delete('telegram-owner-user-id');
        });
        h.beforeTelegramSetConfig = () => {
          h.ownerKey = 'owner-b';
        };
        await expect(adoptPersonalBot({ botId: `bot-${String(connect)}`, channel: 'telegram' })).rejects.toThrow(
          connect ? /OWNER_SCOPE_CHANGED/ : /CONNECT_FAILED/,
        );
        // 没删(成功分支)、也没把快照写回(失败分支): 存储保持 stop 之后的样子。
        expect(h.secrets.get('telegram-bot-token')).toBe('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
        expect(h.secrets.has('telegram-owner-user-id')).toBe(false);
        expect(personal.telegram.clear).not.toHaveBeenCalled();
        expect(personal.telegram.start).not.toHaveBeenCalled();
        await stopBotImConnections();
      }
    });

    it('keeps the WeCom owner already recognised by the personal bot', async () => {
      personalTransports();
      h.secrets.set('wecom-bot-id', 'wb-1');
      h.secrets.set('wecom-bot-secret', 's3cret');
      h.secrets.set('wecom-owner-user-id', 'zhangsan');
      const result = await adoptPersonalBot({ botId: 'bot-mia', channel: 'wecom' });
      expect(h.secrets.get(`${secretKeyPrefixFor(result.connection.id)}wecom-owner-user-id`)).toBe('zhangsan');
      expect([...h.secrets.keys()].filter((key) => key.startsWith('wecom-'))).toEqual([]);
    });

    it('allows direct WeChat companion reassignment from Settings while preserving companion-page conflict guard', async () => {
      const apply = vi.fn(async (commit: () => void) => { commit(); });
      h.botStatus = 'active';
      writeWechatCompanionBinding('bot-mia');
      await expect(setWechatCompanionBinding('bot-other', apply)).rejects.toThrow('WECHAT_COMPANION_IN_USE');
      await setWechatCompanionBinding('bot-other', apply, { allowReassign: true });
      expect(readWechatChannelSettings().companionBotId).toBe('bot-other');
    });

    it('clears stale personal channel project/companion state after adopting a personal bot', async () => {
      personalTransports();
      h.secrets.set('wecom-bot-id', 'wb-2');
      h.secrets.set('wecom-bot-secret', 's3cret');
      writePersonalChannelChoice('wecom', { projectDir: h.root, companionBotId: 'bot-mia' });
      await adoptPersonalBot({ botId: 'bot-mia', channel: 'wecom' });
      expect(readPersonalChannelChoice('wecom')).toEqual({ projectDir: null, companionBotId: null });
    });

    it('resolves handed-over personal Feishu transport for the assigned companion and enforces owner match', () => {
      const personalFeishu = {
        getStatus: () => ({ kind: 'connected' }),
        getOwnerOpenId: () => 'ou_owner_1',
      } as unknown as import('@cindy/im').FeishuIM;
      configureBotImConnectionRuntime({
        removeWechatCompanionBinding: async (update) => { update(); },
        create: () => { throw new Error('unused'); },
        settingsIdentity: () => ({
          telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null,
        }),
        listKnownGroups: async () => [],
        personalFeishuIm: () => personalFeishu,
      });
      writePersonalChannelChoice('feishu', { companionBotId: 'bot-mia' });
      expect(getBotFeishuTransport('bot-mia')).toBe(personalFeishu);
      expect(getBotFeishuTransport('bot-mia', 'ou_owner_1')).toBe(personalFeishu);
      expect(getBotFeishuTransport('bot-mia', 'ou_other')).toBeNull();
      expect(getBotFeishuTransport('bot-other')).toBeNull();
    });

    // Reconnecting after a suspended stop must never write or restart against the next account.
    it('cancels a personal reply-target switch when the account changes during stop', async () => {
      const start = vi.fn(async () => undefined);
      configureBotImPersonalAdoption({
        isReady: () => true,
        telegramGroupActivation: () => undefined,
        personal: {
          feishu: {
            identity: () => 'cli_1',
            stop: async () => { h.ownerKey = 'owner-b'; },
            start,
            clear: vi.fn(async () => undefined),
          },
        },
      });
      h.secrets.set('feishu_bot_app_id', 'cli_1');
      h.secrets.set('feishu_bot_app_secret', 'sec_1');
      const apply = vi.fn();

      await expect(switchPersonalBotReplyTarget('feishu', apply)).rejects.toThrow(/OWNER_SCOPE_CHANGED/);
      expect(apply).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    });

    it('blocks reply-target switching while a personal bot has active or queued work unless allowWhileBusy is set', async () => {
      let busy = true;
      const stop = vi.fn(async () => undefined);
      const start = vi.fn(async () => undefined);
      configureBotImPersonalAdoption({
        isReady: () => true,
        telegramGroupActivation: () => undefined,
        personal: {
          feishu: { identity: () => 'cli_1', isBusy: () => busy, stop, start, clear: vi.fn(async () => undefined) },
        },
      });
      h.secrets.set('feishu_bot_app_id', 'cli_1');
      h.secrets.set('feishu_bot_app_secret', 'sec_1');
      const apply = vi.fn();

      await expect(switchPersonalBotReplyTarget('feishu', apply)).rejects.toThrow(/PERSONAL_BOT_BUSY/);
      expect(stop).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();

      // Deletion cleanup can force-clear even while busy.
      await switchPersonalBotReplyTarget('feishu', apply, { allowWhileBusy: true });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);

      // Idle channel switches normally.
      busy = false;
      await switchPersonalBotReplyTarget('feishu', apply);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(2);
    });
  });
});
