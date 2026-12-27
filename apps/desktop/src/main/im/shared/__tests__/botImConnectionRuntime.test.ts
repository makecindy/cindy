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
  botStatusById: new Map<string, string | null>(),
  botStatusFailures: new Set<string>(),
  warn: vi.fn(),
  botStatusGate: null as Promise<void> | null,
  onBotStatusRead: null as ((botId: string) => void) | null,
  archived: [] as string[],
  archiveCalls: [] as unknown[],
  sent: [] as Array<{ channel: string; payload: unknown }>,
  untrustedSend: vi.fn(),
  ownerKey: 'owner-a',
  drainWechat: vi.fn(async (update: () => void, isCurrent: () => boolean) => { if (isCurrent()) update(); }),
  beforeTelegramSetConfig: null as (() => Promise<void> | void) | null,
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.root },
  ipcMain: { handle: vi.fn((name: string, handler: (event: unknown, payload: unknown) => unknown) => h.ipcHandlers.set(name, handler)) },
  BrowserWindow: {
    getAllWindows: () => [
      { trusted: true, isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } },
      { trusted: false, isDestroyed: () => false, webContents: { send: h.untrustedSend } },
    ],
  },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: h.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', 'owner-a', ...parts),
  activeOwnerScopeKey: () => h.ownerKey,
  isAppSessionBoundaryPending: () => false,
}));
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
          where: (botId: string) => ({
            limit: async () => {
              h.onBotStatusRead?.(botId);
              await h.botStatusGate;
              if (h.botStatusFailures.has(botId)) throw Object.assign(new Error('database is locked: /private/owner/credentials.db'), { code: 'SQLITE_BUSY' });
              const status = h.botStatusById.has(botId) ? h.botStatusById.get(botId) : h.botStatus;
              return status === null ? [] : [{ status }];
            },
          }),
        }),
      }),
    },
  }),
}));
vi.mock('../../../localDb/schema', () => ({ botProfiles: { id: 'id', status: 'status' } }));
vi.mock('drizzle-orm', () => ({ eq: (_column: unknown, value: unknown) => value }));
vi.mock('../../../localDb/ipc/bots', () => ({
  archiveBotChannelLanes: vi.fn(async (input: unknown) => {
    h.archiveCalls.push(input);
    return h.archived;
  }),
}));
vi.mock('../../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: (win: { trusted: boolean }) => win.trusted,
}));

import {
  addBotImConnection,
  getBotIMessageConfig,
  updateBotIMessageConfig,
  buildBotImConnectionListPayload,
  broadcastBotImConnectionsChanged,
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
  __testing,
} from '../botImConnectionRuntime';
import { addBotImConnectionRecord, listBotImConnections, secretKeyPrefixFor } from '../botImConnectionStore';
import { regionalClientGate } from '../../regionalClientHandoff.js';
import { createWecomRegistration } from '../botImWecomRegistrationCore';
import { beginFeishuRegistration, cancelFeishuRegistration } from '../botImFeishuRegistrationCore';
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
    setStatus: set,
    onStatusChange: (handler: StatusHandler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    getConfigState: () => ({ status, ownerUserId: h.secrets.get(`${prefix}telegram-owner-user-id`) ?? null, botUsername: 'mia_bot' }),
    setConfig: vi.fn(async (payload: { token: string; ownerUserId: string }) => {
      await h.beforeTelegramSetConfig?.();
      if (telegramSaveTimesOutOnce) {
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

  it('validates archive IPC payload before entering the lane runtime', async () => {
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:archive-lane')!;
    expect(handler).toBeTypeOf('function');
    expect(() => handler({}, { id: 'a1b2c3d4e5f6', sessionId: '../outside' })).toThrow(/INVALID_PARAMS/);
    expect(() => handler({}, { id: 'invalid', sessionId: 'session' })).toThrow(/INVALID_PARAMS/);
    expect(h.archiveCalls).toEqual([]);
  });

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
    h.botStatusById.clear();
    h.botStatusFailures.clear();
    h.botStatusGate = null;
    h.onBotStatusRead = null;
    h.archived = [];
    h.archiveCalls = [];
    h.sent = [];
    h.untrustedSend.mockClear();
    h.ownerKey = 'owner-a';
    h.beforeTelegramSetConfig = null;
    created.length = 0;
    createdOther.length = 0;
    connectOutcome = true;
    telegramConflictAfterConnect = false;
    telegramSaveTimesOutOnce = false;
    adoptionTesting.reset();
    h.drainWechat.mockClear();
    installRuntime();
  });

  function installRuntime(configure = configureBotImConnectionRuntime) {
    configure({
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
  }

  it('includes unbound plugin pairing candidates alongside Feishu settings in trusted windows only', async () => {
    const candidates = { relay: [{ label: 'Contact', senderId: 'external', routeKey: 'private' }] };
    configureBotImConnectionRuntime({ removeWechatCompanionBinding: h.drainWechat, create: vi.fn(),
      settingsIdentity: vi.fn(), listKnownGroups: vi.fn(), pluginConnections: {
        list: () => [], pairingCandidates: () => candidates, bind: vi.fn(), has: vi.fn(), unbind: vi.fn(),
        unbindForBot: vi.fn(), lanes: vi.fn(), manageLane: vi.fn(),
      } });
    registerBotImConnectionIpc();
    await expect(h.ipcHandlers.get('botImConnection:set-feishu-reply-setting')!({}, {
      id: 'personal', setting: 'progressCard', enabled: false,
    })).resolves.toEqual({ enabled: false });
    const payload = { connections: [], personalFeishuReply: { progressCard: false },
      pluginConnections: [], pluginPairingCandidates: candidates, pluginGroupToolsSupported: false };
    expect(buildBotImConnectionListPayload()).toEqual(payload);
    expect(h.sent.at(-1)?.payload).toEqual(payload);
    broadcastBotImConnectionsChanged();
    expect(h.sent.at(-1)?.payload).toEqual(payload);
    expect(h.untrustedSend).not.toHaveBeenCalled();
  });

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
    expect(getBotFeishuTransport('bot-mia', 'ou_target')).toBeNull();
    expect(getBotFeishuTransport('unrelated-bot')).toBeNull();
    await stopBotImConnections();
    expect(getBotFeishuTransport('bot-mia')).toBeNull();
  });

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

    expect(listBotImDiscordChannels(mia.connection.id)).toMatchObject({
      connectionId: mia.connection.id, online: true, access: { channels: [] },
      guilds: [{ id: guild, channels: [{ id: channel, permissions: { send: true } }] }],
    });

    const saved = await setBotImDiscordChannelAccess(mia.connection.id, {
      channels: [{ guildId: guild, channelId: channel, allowMembers: true }, { guildId: 'junk', channelId: channel }],
    });
    expect(saved.access).toEqual({ channels: [{ guildId: guild, channelId: channel, allowMembers: true }] });
    expect(connectionStore.readBotImConnection(mia.connection.id)?.discordChannelAccess).toEqual(saved.access);
    expect(__testing.instances.get(mia.connection.id)?.record.discordChannelAccess).toEqual(saved.access);
    expect(listBotImDiscordChannels(zed.connection.id).access).toEqual({ channels: [] });

    const guildLevel = await setBotImDiscordChannelAccess(mia.connection.id, {
      channels: [],
      guilds: [{ guildId: guild, enabled: true, mode: 'all', allowMembers: true }],
    });
    expect(guildLevel).toMatchObject({ accessVersion: 2, access: { guilds: [{ guildId: guild, mode: 'all', allowMembers: true }] } });

    await setBotImDiscordChannelAccess(mia.connection.id, { channels: [] });
    expect(connectionStore.readBotImConnection(mia.connection.id)?.discordChannelAccess).toBeUndefined();

    await expect(setBotImDiscordChannelAccess(telegram.connection.id, { channels: [{ guildId: guild, channelId: channel }] }))
      .rejects.toThrow(/NOT_FOUND/);
    expect(() => listBotImDiscordChannels(telegram.connection.id)).toThrow(/NOT_FOUND/);
    expect(connectionStore.readBotImConnection(telegram.connection.id)?.discordChannelAccess).toBeUndefined();

    await setBotImDiscordChannelAccess(zed.connection.id, { channels: [{ guildId: guild, channelId: channel }] });
    await removeBotImConnection(zed.connection.id);
    expect(connectionStore.readBotImConnection(zed.connection.id)).toBeNull();
    expect(() => listBotImDiscordChannels(zed.connection.id)).toThrow(/NOT_FOUND/);
  });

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

  it.each(['reactions', 'progressCard'])('toggles Feishu %s through the settings IPC', async (setting) => {
    const feishu = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'feishu' });
    const telegram = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'telegram' });
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:set-feishu-reply-setting')!;
    expect(await handler({}, { setting, id: feishu.id, enabled: false })).toEqual({ enabled: false });
    expect(await handler({}, { setting, id: 'personal', enabled: false })).toEqual({ enabled: false });
    expect(await h.ipcHandlers.get('botImConnection:list')!({}, undefined)).toMatchObject({ personalFeishuReply: { [setting]: false } });
    await handler({}, { setting, id: 'personal', enabled: true });
    expect(await h.ipcHandlers.get('botImConnection:list')!({}, undefined)).not.toHaveProperty('personalFeishuReply');
    const on = await h.ipcHandlers.get('botImConnection:list')!({}, undefined) as { connections: Array<{ id: string; feishuReply?: Record<string, false> }> };
    expect(connectionStore.readBotImConnection(feishu.id)?.feishuReply).toEqual({ [setting]: false });
    expect(on.connections.find((view) => view.id === feishu.id)?.feishuReply).toEqual({ [setting]: false });
    await handler({}, { setting, id: feishu.id, enabled: true });
    expect(connectionStore.readBotImConnection(feishu.id)?.feishuReply).toBeUndefined();
    expect(() => handler({}, { id: feishu.id, setting: 'invalid', enabled: false })).toThrow(/INVALID_PARAMS/);
    await expect(handler({}, { setting, id: telegram.id, enabled: false })).rejects.toThrow(/NOT_FOUND/);
    expect(() => handler({}, { setting, id: feishu.id, enabled: 'yes' })).toThrow(/INVALID_PARAMS/);
  });

  it.each(['reactions', 'progressCard'])('rejects Feishu %s while the Host manages IM in client mode', async (setting) => {
    const feishu = await addBotImConnectionRecord({ botId: 'bot-mia', channel: 'feishu' });
    registerBotImConnectionIpc();
    const handler = h.ipcHandlers.get('botImConnection:set-feishu-reply-setting')!;
    setHostClientMode(true);
    try {
      await expect(handler({}, { setting, id: feishu.id, enabled: false })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(connectionStore.readBotImConnection(feishu.id)?.feishuReply).toBeUndefined();
    } finally {
      setHostClientMode(false);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    laneTesting.setStore(null);
    await stopBotImConnections();
    fs.rmSync(h.root, { recursive: true, force: true });
  });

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
          expect(getBotIMessageLaneTarget('bot-new', `lane:${chat.guid}`)?.chat).toBe(chat.guid);
          expect(getBotIMessageLaneTarget('bot-mia', `lane:${chat.guid}`)).toBeNull();
          return;
        }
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
        const originalTransport = transport;
        const second = await addBotImConnection({ botId: 'bot-other', channel: 'imessage', ...config, password: 'test-only' });
        expect(second.connection.botContextId).toBe(`imessage-${second.connection.id}`);
        expect(second.connection.botContextId).not.toBe(legacyContextId);
        await removeBotImConnection(second.connection.id);
        expect(h.archiveCalls).toEqual([{ routeKeyPrefix: companionConnectionRouteKeyPrefix('imessage', second.connection.botContextId!) }]);
        expect(connectionStore.readBotImConnection(result.connection.id)?.botContextId).toBe(legacyContextId);
        expect(originalTransport.getStatus().kind).toBe('connected');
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
    const editing = expect(updateBotIMessageConfig(record.id, { ...config, listenPort: 1 })).rejects.toThrow('BLUEBUBBLES_INVALID_CONFIG');
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    const [imported] = await Promise.all([importing, editing]);
    expect(imported.connection.botId).toBe('bot-mia');
    const next = await addBotImConnection({ botId: 'bot-other', channel: 'telegram',
      token: '654321:ZYXWVUTSRQPONMLKJIHGFEDCBA', ownerUserId: '4242' });
    expect(next.connection.botId).toBe('bot-other');
  });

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
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([binding, deletion]);
    expect(readWechatChannelSettings().companionBotId).toBeUndefined();
    const apply = vi.fn(async (commit: () => void) => { commit(); });
    await expect(setWechatCompanionBinding('bot-mia', apply)).rejects.toThrow('BOT_INACTIVE');
    expect(apply).not.toHaveBeenCalled();
    h.botStatus = 'active';
    await setWechatCompanionBinding('bot-other', apply);
    expect(readWechatChannelSettings().companionBotId).toBe('bot-other');
  });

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
    expect(readWechatChannelSettings()).toEqual({ version: 1, workingDir: before.workingDir, syncDesktopReplies: false, workingDirAvailable: true });
    expect(h.secrets).toEqual(secrets);
    expect(h.sent).toEqual([{ channel: 'wechatBot:channel-settings-changed', payload: readWechatChannelSettings() }]);
  });

  it('projects only the requested teammate connections after transports stop', async () => {
    const a = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await addBotImConnection({ botId: 'bot-other', channel: 'telegram', token: '2:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    expect(buildBotImConnectionListPayload('bot-mia').connections.map(r => r.id)).toEqual([a.connection.id]);
    expect(buildBotImConnectionListPayload('absent').connections).toEqual([]);
    expect(buildBotImConnectionListPayload().connections).toHaveLength(2);
  });

  it('retires other bot transports even if one close needs a retry', async () => {
    const first = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    const second = await addBotImConnection({ botId: 'bot-other', channel: 'telegram', token: '2:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    const [retrying, closed] = created;
    retrying!.im.dispose.mockRejectedValueOnce(new Error('socket still active'));

    await expect(stopBotImConnections(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    expect([...__testing.instances.keys()]).toEqual([first.connection.id]);
    expect(__testing.instances.has(second.connection.id)).toBe(false);
    expect(retrying!.orchestrator.unregister).not.toHaveBeenCalled();
    expect(closed!.orchestrator.unregister).toHaveBeenCalledOnce();

    h.sent = [];
    retrying!.im.setStatus({ kind: 'connected', appId: '778' });
    expect(h.sent.map(entry => entry.channel)).toEqual(['botImConnection:changed']);
    await vi.waitFor(() => expect(connectionStore.readBotImConnection(first.connection.id)?.botContextId).toBe('778'));

    await stopBotImConnections(true);
    expect(retrying!.im.dispose).toHaveBeenCalledTimes(2);
    expect(closed!.im.dispose).toHaveBeenCalledOnce();
    expect(__testing.instances.size).toBe(0);
    h.sent = [];
    retrying!.im.setStatus({ kind: 'connected', appId: '779' });
    expect(h.sent).toEqual([]);
    expect(connectionStore.readBotImConnection(first.connection.id)?.botContextId).toBe('778');
  });

  it('keeps an unconfirmed bot close retryable after best-effort stop removes it from routing', async () => {
    await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    const { im, orchestrator } = created[0]!;
    const closeError = new Error('socket still active');
    im.dispose.mockImplementationOnce(async () => {
      im.setStatus({ kind: 'connected', appId: '778' });
      throw closeError;
    }).mockRejectedValueOnce(closeError);

    h.sent = [];
    await stopBotImConnections();
    expect(__testing.instances.size).toBe(0);
    expect(orchestrator.unregister).toHaveBeenCalledOnce();
    expect(h.sent).toEqual([]);
    await expect(stopBotImConnections(true)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    await stopBotImConnections(true);
    expect(im.dispose).toHaveBeenCalledTimes(3);
    expect(orchestrator.unregister).toHaveBeenCalledOnce();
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

  describe('unreadable connections file', () => {
    const storePath = () => path.join(h.root, 'owners', 'owner-a', 'bot-im-connections.json');
    const corrupt = '{"connections": {';
    const hasSecrets = (id: string) => [...h.secrets.keys()].some((key) => key.startsWith(secretKeyPrefixFor(id)));

    async function connectTwoCompanions() {
      const telegram = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
      const wecom = await addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' });
      const other = await addBotImConnection({ botId: 'bot-noa', channel: 'telegram', token: '2:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4343' });
      const ids = { telegram: telegram.connection.id, wecom: wecom.connection.id, other: other.connection.id };
      const fakes = { telegram: created[0]!, wecom: createdOther[0]!, other: created[1]! };
      await vi.waitFor(() => expect(listBotImConnections().every((row) => row.botContextId)).toBe(true));
      return { ids, fakes };
    }

    it('stops only the deleted companion and keeps it stopped after the file is repaired', async () => {
      const { ids, fakes } = await connectTwoCompanions();
      const valid = fs.readFileSync(storePath(), 'utf8');
      fs.writeFileSync(storePath(), corrupt);

      await removeBotImConnectionsForBot('bot-mia');

      expect([...__testing.instances.keys()]).toEqual([ids.other]);
      expect(fakes.telegram.im.dispose).toHaveBeenCalled();
      expect(fakes.wecom.im.dispose).toHaveBeenCalled();
      expect(fakes.other.im.dispose).not.toHaveBeenCalled();
      expect([hasSecrets(ids.telegram), hasSecrets(ids.wecom), hasSecrets(ids.other)]).toEqual([false, false, true]);
      expect(h.archiveCalls).toContainEqual({ routeKeyPrefix: companionConnectionRouteKeyPrefix('telegram', '777') });
      expect(fs.readFileSync(storePath(), 'utf8')).toBe(corrupt);

      await stopBotImConnections();
      h.botStatusById.set('bot-mia', null);
      fs.writeFileSync(storePath(), valid);
      created.length = 0;
      createdOther.length = 0;
      await startBotImConnections();

      expect([...__testing.instances.keys()]).toEqual([ids.other]);
      expect(created.find((entry) => entry.record.id === ids.other)!.im.init).toHaveBeenCalledOnce();
      expect([...created, ...createdOther].filter((entry) => entry.record.botId === 'bot-mia')
        .flatMap((entry) => entry.im.init.mock.calls)).toEqual([]);
      expect(fs.readFileSync(storePath(), 'utf8')).toBe(valid);
    });

    it('keeps stopping the remaining connections when one of them fails to stop', async () => {
      const { ids, fakes } = await connectTwoCompanions();
      fakes.telegram.orchestrator.disposeAllSessions.mockRejectedValueOnce(new Error('session busy'));
      (fakes.telegram.im as ReturnType<typeof fakeTelegram>).disconnect.mockRejectedValueOnce(new Error('offline'));
      fakes.telegram.im.dispose.mockRejectedValueOnce(new Error('socket stuck'));
      fakes.telegram.orchestrator.unregister.mockImplementationOnce(() => { throw new Error('registry gone'); });
      fs.writeFileSync(storePath(), corrupt);

      await expect(removeBotImConnectionsForBot('bot-mia')).resolves.toBeUndefined();

      expect(__testing.instances.has(ids.wecom)).toBe(false);
      expect(__testing.instances.has(ids.other)).toBe(true);
      expect(fakes.wecom.im.dispose).toHaveBeenCalled();
      expect([hasSecrets(ids.wecom), hasSecrets(ids.other)]).toEqual([false, true]);
      expect(fakes.other.im.dispose).not.toHaveBeenCalled();
      await stopBotImConnections();
      expect(fakes.telegram.im.dispose).toHaveBeenCalledTimes(2);
      expect(__testing.instances.size).toBe(0);
      expect(fs.readFileSync(storePath(), 'utf8')).toBe(corrupt);
    });

    it('leaves the unreadable file in place and rejects new connections', async () => {
      fs.mkdirSync(path.dirname(storePath()), { recursive: true });
      fs.writeFileSync(storePath(), corrupt);

      expect(listBotImConnections()).toEqual([]);
      await startBotImConnections();
      await expect(addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' }))
        .rejects.toThrow(/unreadable/);

      expect(fs.readFileSync(storePath(), 'utf8')).toBe(corrupt);
      expect(h.secrets.size).toBe(0);
      expect(__testing.instances.size).toBe(0);
    });
  });

  it('starts a connection when the companion profile cannot be read', async () => {
    const added = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    created.length = 0;
    h.botStatusFailures.add('bot-mia');
    h.warn.mockClear();

    await startBotImConnections();

    expect(h.warn).toHaveBeenCalledWith('bot im connection start: read profile failed: SQLITE_BUSY');
    expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/database is locked|private|credentials\.db/);

    expect([...__testing.instances.keys()]).toEqual([added.connection.id]);
    expect(created[0]!.im.init).toHaveBeenCalledOnce();
  });

  it('does not connect when the runtime stops while the companion profile is being read', async () => {
    await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    created.length = 0;
    let release!: () => void;
    h.botStatusGate = new Promise<void>((resolve) => { release = resolve; });

    const starting = startBotImConnections();
    await vi.waitFor(() => expect(created).toHaveLength(1));
    await stopBotImConnections();
    release();
    await starting;

    expect(created[0]!.im.init).not.toHaveBeenCalled();
    expect(__testing.instances.size).toBe(0);
  });

  it('skips starting a connection for a companion in deleting status', async () => {
    const added = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    created.length = 0;
    h.botStatusById.set('bot-mia', 'deleting');

    await startBotImConnections();

    expect(__testing.instances.has(added.connection.id)).toBe(false);
    expect(created.flatMap((entry) => entry.im.init.mock.calls)).toEqual([]);
  });

  it.each(['delete', 'stop', 'switch'] as const)('does not publish a stale startup after %s', async (action) => {
    const added = await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    created.length = 0;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    h.onBotStatusRead = () => { entered.resolve(); };
    h.botStatusGate = gate.promise;

    const boot = startBotImConnections();
    await entered.promise;
    if (action === 'delete') {
      fs.writeFileSync(path.join(h.root, 'owners', 'owner-a', 'bot-im-connections.json'), '{"connections": {');
      await removeBotImConnectionsForBot('bot-mia');
    } else if (action === 'stop') {
      await stopBotImConnections();
    } else {
      h.ownerKey = 'owner-b';
    }
    gate.resolve();
    await boot;

    expect(__testing.instances.has(added.connection.id)).toBe(false);
    expect(created.flatMap((entry) => entry.im.init.mock.calls)).toEqual([]);
  });

  it.each(['delete', 'stop'] as const)('does not init while %s is awaiting dispose', async (action) => {
    await addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await stopBotImConnections();
    created.length = 0;
    const reading = Promise.withResolvers<void>();
    const status = Promise.withResolvers<void>();
    const disposing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    h.onBotStatusRead = () => { reading.resolve(); };
    h.botStatusGate = status.promise;
    const boot = startBotImConnections();
    await reading.promise;
    const { im } = created[0]!;
    im.dispose.mockImplementationOnce(async () => { disposing.resolve(); await closed.promise; return undefined; });
    fs.writeFileSync(path.join(h.root, 'owners', 'owner-a', 'bot-im-connections.json'), '{"connections": {');
    const cleanup = action === 'delete' ? removeBotImConnectionsForBot('bot-mia') : stopBotImConnections();
    await disposing.promise;
    status.resolve();
    try { await boot; } finally { closed.resolve(); await cleanup; }
    expect(im.init).not.toHaveBeenCalled();
    expect(__testing.instances.size).toBe(0);
  });

  it('does not publish a late add after removal', async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    h.onBotStatusRead = () => { entered.resolve(); };
    h.botStatusGate = gate.promise;

    const add = addBotImConnection({ botId: 'bot-mia', channel: 'telegram', token: '1:ABCDEFGHIJKLMNOPQRSTUVWXYZ', ownerUserId: '4242' });
    await entered.promise;
    await removeBotImConnectionsForBot('bot-mia');
    gate.resolve();
    await expect(add).rejects.toThrow(/CANCELLED|BOT_INACTIVE/);
    expect(created).toHaveLength(0);
    expect(__testing.instances.size).toBe(0);
  });

  it('keeps regional gate scope for live regional connections when the connections file is corrupt', async () => {
    await addBotImConnection({ botId: 'bot-mia', channel: 'wecom', wecomBotId: 'wb-1', secret: 's3cret' });
    fs.writeFileSync(path.join(h.root, 'owners', 'owner-a', 'bot-im-connections.json'), '{"connections": {');
    const enabledSpy = vi.spyOn(regionalClientGate, 'enabled').mockReturnValue(true);
    const runSpy = vi.spyOn(regionalClientGate, 'run');
    try {
      await removeBotImConnectionsForBot('bot-mia');
      expect(runSpy).toHaveBeenCalledWith('wechat', expect.any(Function));
    } finally {
      enabledSpy.mockRestore();
      runSpy.mockRestore();
    }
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
    expect(h.secrets.get(`${secretKeyPrefixFor(wecom.connection.id)}wecom-bot-id`)).toBe('wb-1');
    expect(h.secrets.has('wecom-bot-id')).toBe(false);
    expect(h.secrets.has('dingtalk-bot-app-key')).toBe(false);
    expect(h.secrets.has('discord-bot-token')).toBe(false);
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

  it.each(['wecom', 'feishu'] as const)('cleans a cancelled %s registration after credential publication', async channel => {
    const saved = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const dispose = vi.fn(), onStatus = vi.fn();
    configureBotImConnectionRuntime({
      settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, discordToken: null, wecomBotId: null, dingtalkAppKey: null }), listKnownGroups: async () => [],
      removeWechatCompanionBinding: h.drainWechat,
      create: record => {
        const prefix = secretKeyPrefixFor(record.id);
        const persist = async (key: string, secret: string) => {
          h.secrets.set(prefix + key, 'bot');
          h.secrets.set(prefix + secret, 'secret');
          saved.resolve();
          await resume.promise;
        };
        const im = {
          dispose, onStatusChange: () => () => {}, getStatus: () => ({ kind: 'connected', appId: 'bot' }),
          setConfig: async () => { await persist('wecom-bot-id', 'wecom-bot-secret'); return {}; },
          saveCredentials: async () => { await persist('feishu_bot_app_id', 'feishu_bot_app_secret'); return { verdict: 'connected' }; },
        };
        return { kind: channel, im: im as never, orchestrator: fakeOrchestrator() as never };
      },
    });
    const add = vi.fn(addBotImConnection);
    const common = { readBotStatus: async () => 'active', isOwnerBoundaryPending: () => false,
      addConnection: add, removeConnection: removeBotImConnection, log: { warn: vi.fn() } };
    const qr = { verificationUrl: 'https://example.test/qr', interval: 1, expiresIn: 90 };
    const wecom = createWecomRegistration({ ...common, ownerKey: () => h.ownerKey, assertWritable: () => {},
      request: async () => ({ ...qr, scode: 's', qrPageUrl: qr.verificationUrl }),
      poll: async () => ({ status: 'success', result: { botId: 'bot', secret: 'secret' } }),
      onStatus: (_owner, status) => onStatus(status),
    });
    vi.useFakeTimers();
    try {
      const payload = { botId: 'bot-mia', service: 'feishu' };
      const run = channel === 'wecom' ? await wecom.begin(payload) : await beginFeishuRegistration({
        ...common, activeOwnerKey: () => h.ownerKey, onStatus,
        request: async () => ({ ...qr, deviceCode: 'd', userCode: 'u' }),
        poll: async () => ({ status: 'success', result: { clientId: 'bot', clientSecret: 'secret', ownerOpenId: null, tenantBrand: null } }),
      }, payload);
      await vi.advanceTimersByTimeAsync(1000);
      await saved.promise;
      expect(h.secrets.size).toBe(2);
      (channel === 'wecom' ? wecom.cancel : cancelFeishuRegistration)({ runId: run.runId });
      expect(onStatus).toHaveBeenCalledWith({ status: 'cancelled', runId: run.runId });
      resume.resolve();
      await expect(add.mock.results[0]!.value).rejects.toThrow(/CANCELLED/);
      expect({ records: listBotImConnections().length, live: __testing.instances.size, secrets: h.secrets.size })
        .toEqual({ records: 0, live: 0, secrets: 0 });
      expect(dispose).toHaveBeenCalledOnce();
    } finally { resume.resolve(); vi.useRealTimers(); }
  });

  describe('moving the settings-page bot to a teammate', () => {
    function personalTransports(configure = configureBotImPersonalAdoption) {
      const make = (): PersonalBotTransport & Record<'stop' | 'start' | 'clear', ReturnType<typeof vi.fn>> => ({
        identity: () => '@mia_bot',
        stop: vi.fn(async () => undefined),
        start: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
      });
      const personal = { telegram: make(), feishu: make(), wecom: make(), dingtalk: make(), discord: make() };
      configure({
        isReady: () => true,
        personal,
        telegramGroupActivation: () => ({ '-1001': 'always', '-1002': 'mention' }),
      });
      return personal;
    }

    it('drains an admitted Telegram adoption through retirement before closing its single transport', async () => {
      // reset-modules: 资料移交永久关闭该进程的 IM 准入，本用例使用独立实例。
      vi.resetModules();
      const runtime = await import('../botImConnectionRuntime');
      const adoption = await import('../botImPersonalAdoption');
      installRuntime(runtime.configureBotImConnectionRuntime);
      const personal = personalTransports(adoption.configureBotImPersonalAdoption);
      const token = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      h.secrets.set('telegram-bot-token', token);
      h.secrets.set('telegram-owner-user-id', '42');
      const configuring = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      h.beforeTelegramSetConfig = () => { configuring.resolve(); return resume.promise; };
      const moving = adoption.adoptPersonalBot({ botId: 'bot-mia', channel: 'telegram' });
      await configuring.promise;
      const closed = vi.fn();
      const drain = runtime.beginBotImRetirement().then(closed);
      const denied = expect(runtime.addBotImConnection({ botId: 'bot-other', channel: 'telegram', token, ownerUserId: '42' }))
        .rejects.toThrow('IM_RETIRED');
      const outcome = Promise.allSettled([moving, denied]);
      await new Promise(resolve => setImmediate(resolve));
      try { expect(closed).not.toHaveBeenCalled(); } finally { resume.resolve(); }
      try {
        await drain;
        expect(h.secrets.has('telegram-bot-token')).toBe(false);
        expect(personal.telegram.start).not.toHaveBeenCalled();
        await runtime.stopBotImConnections(true);
        expect(await outcome).toMatchObject([
          { status: 'fulfilled', value: { connection: { botId: 'bot-mia' } } }, { status: 'fulfilled' },
        ]);
        const records = listBotImConnections();
        expect(records).toHaveLength(1);
        expect([...h.secrets.entries()].filter(([, value]) => value === token))
          .toEqual([[secretKeyPrefixFor(records[0]!.id) + 'telegram-bot-token', token]]);
        expect(personal.telegram.start).not.toHaveBeenCalled();
        expect(personal.telegram.clear).toHaveBeenCalledOnce();
        expect(created).toHaveLength(1);
        expect(created[0]!.im.dispose).toHaveBeenCalledOnce();
        expect(runtime.__testing.instances.size).toBe(0);
      } finally { await runtime.stopBotImConnections(true); }
    });

    it('keeps the adoption winner when an add races its credential publication', async () => {
      const personal = personalTransports();
      const token = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      h.secrets.set('telegram-bot-token', token);
      h.secrets.set('telegram-owner-user-id', '42');
      const gate = Promise.withResolvers<void>(), published = Promise.withResolvers<void>();
      const persist = connectionStore.addBotImConnectionRecord;
      const spy = vi.spyOn(connectionStore, 'addBotImConnectionRecord').mockImplementationOnce(async (...args) => {
        const record = await persist(...args);
        published.resolve();
        await gate.promise;
        return record;
      });
      const winner = adoptPersonalBot({ botId: 'bot-mia', channel: 'telegram' });
      await published.promise;
      const loser = addBotImConnection({ botId: 'bot-other', channel: 'telegram', token, ownerUserId: '42' });
      const denied = expect(loser).rejects.toThrow('TOKEN_IN_USE');
      try { await startBotImConnections(); } finally { gate.resolve(); spy.mockRestore(); }
      const result = await winner;
      await denied;
      expect(created).toHaveLength(1);
      expect(personal.telegram.start).not.toHaveBeenCalled();
      expect(listBotImConnections().map(row => row.id)).toEqual([result.connection.id]);
      expect(__testing.instances.get(result.connection.id)?.transport.im).toBe(created[0]!.im);
      expect(h.secrets.get(secretKeyPrefixFor(result.connection.id) + 'telegram-bot-token')).toBe(token);
    });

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
      personal.telegram.stop.mockImplementation(async () => {
        h.secrets.delete('telegram-owner-user-id');
      });
      await expect(adoptPersonalBot({ botId: 'bot-mia', channel: 'telegram' })).rejects.toThrow(/CONNECT_FAILED/);
      expect(new Map(h.secrets)).toEqual(before);
      expect(personal.telegram.start).toHaveBeenCalledOnce();
      expect(personal.telegram.clear).not.toHaveBeenCalled();
      expect(listBotImConnections()).toEqual([]);
    });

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

      await switchPersonalBotReplyTarget('feishu', apply, { allowWhileBusy: true });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);

      busy = false;
      await switchPersonalBotReplyTarget('feishu', apply);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(2);
    });
  });
});
