import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { BlueBubblesIM, DingTalkIM, IMHost, IMMessageEvent } from '@cindy/im';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbTransport } from '../../../localDb/client/DbTransport.js';

const h = vi.hoisted(() => ({
  root: '',
  failQueries: false,
  online: true,
  afterBuddiesRead: null as (() => void) | null,
  client: null as { drizzle: unknown } | null,
  answered: [] as string[],
  feishuHandlers: {} as Record<string, (data: unknown) => Promise<unknown>>,
}));

vi.mock('../../../appSessionState', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../appSessionState')>()),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, ...parts),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  maskPath: (p: string) => p,
}));
vi.mock('../../../localDb/client/current', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
  getCurrentDbClientSnapshot: () => h.client,
}));
vi.mock('../../../maker-ipc/taskFileHandoff', () => ({ taskFileHandoffRoot: (id: string) => '/handoff/' + id }));
vi.mock('../../../maker-ipc/register', () => ({
  acquirePendingAgentSwitchForDirectSend: vi.fn(),
  acquirePendingAgentSwitchForImSend: vi.fn(),
  registerSwitchedSessionVendorOptionsResolver: vi.fn(() => () => {}),
}));
vi.mock('../channelDefaultRouteSync', () => ({ createImChannelDefaultRouteSync: () => ({}) }));
vi.mock('../controlProjects', async importOriginal => ({
  ...(await importOriginal<typeof import('../controlProjects')>()), listProjectsForControl: async () => [],
}));
vi.mock('../sessionRepo', () => ({ createImSessionRepo: () => ({}) }));
vi.mock('../cardBuilders', () => ({ createCardBuilders: () => ({}) }));
vi.mock('../slashCommands', async importOriginal => ({
  ...(await importOriginal<typeof import('../slashCommands')>()), createSlashHandlers: () => ({}),
}));
vi.mock('../turnRunner', () => ({
  createTurnRunner: () => ({
    runAgentTurn: async (args: { text: string }) => { h.answered.push(args.text); },
    persistInboundUserMessageEarly: async () => null,
  }),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  WSClient: class {
    constructor(private readonly options: { onReady?: () => void }) {}
    start() { this.options.onReady?.(); }
    close() {}
  },
  EventDispatcher: class {
    register(handlers: typeof h.feishuHandlers) { h.feishuHandlers = handlers; return this; }
  },
  Client: class { async request() { return {}; } },
  defaultHttpInstance: { request: async () => ({}) },
  LoggerLevel: { info: 'info' },
  Domain: { Feishu: 'feishu', Lark: 'lark' },
  AppType: { SelfBuild: 0 },
}));

import * as ownerGuard from '../../../../../../../packages/lizi-im/src/feishu/ownerGuard.js';
import * as feishuWs from '../../../../../../../packages/lizi-im/src/feishu/wsClient.js';
import { runInScope } from '../../../../../../../packages/lizi-im/src/feishu/moduleScope.js';
import { IM_CHAT_COMPANION_MEMBER_GATE_INTRODUCED_AT as GATE_AT } from '../../../../shared/imChatSettings';
import type { BotImConnectionRecord } from '../../../../shared/botImConnection';
import { createDrizzleProxy } from '../../../localDb/client/drizzleProxy';
import { botProfiles, botSessionLinks, messages, sessions } from '../../../localDb/schema';
import * as control from '../../../maker-ipc/register';
import { activateImAccountBoundary } from '../../accountBoundary';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';
import { wireDingTalkOrchestrator } from '../../dingtalk/index';
import { wireFeishuOrchestrator } from '../../feishu/index';
import { createFeishuUiText } from '../../feishu/uiTextCore';
import { createBotImTransports } from '../../hostCore';
import { wireIMessageOrchestrator } from '../../imessage/adapter';
import { buildBotImConnectionChatSource } from '../botImChatSourceCore';
import type { BotImTransportInstance } from '../botImConnectionCore';
import { readBotImConnection, removeDelegatedIMessageGroups } from '../botImConnectionStore';
import { listImChatSettingsForUi, saveImChatSettings } from '../chatSettingsService';
import { registerBotImChatSourceResolver, registerImChatSource, unregisterImChatSource } from '../chatSources';
import { __testing as storeTesting, imChatSettingsFile, readImChatSettings, writeImChatSettings } from '../chatSettingsStore';
import { __testing as gateTesting, createPersonalGuestGate, ensureImChatMembersSeeded, imCompanionSettingsKey } from '../guestGate';

bindImRuntimeFixture({ sessionControl: control });

const BUDDY = 'buddy-1';
const CONNECTION = '0000000000c1';
const DAY = 86_400_000;
const BEFORE = GATE_AT - DAY;
const AFTER = GATE_AT + DAY;
type Channel = 'dingtalk' | 'feishu' | 'imessage';
const BOTS: Record<Channel, string> = { dingtalk: 'ding-buddy-app', feishu: 'cli_buddy', imessage: 'imsg_buddy' };
const chat = (channel: Channel, name: string) =>
  channel === 'dingtalk' ? `cid-${name}` : channel === 'feishu' ? `oc_${name}` : `any;+;${name}`;

function tableSql(table: SQLiteTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map((col) => {
    const value = col.default;
    const fallback = value === undefined || typeof value === 'object'
      ? '' : ` DEFAULT ${typeof value === 'string' ? `'${value}'` : Number(value)}`;
    return `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}${col.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  return `CREATE TABLE "${config.name}" (${columns.join(', ')})`;
}

let sqlite: InstanceType<typeof Database>;
let drizzle: ReturnType<typeof createDrizzleProxy>;
let deliver: (event: IMMessageEvent) => Promise<void>;
let closers: Array<() => unknown>;
let nextId = 0;

function saveConnection(channel: Channel, createdAt: number, extra: Partial<BotImConnectionRecord> = {}): void {
  fs.writeFileSync(path.join(h.root, 'bot-im-connections.json'), JSON.stringify({
    connections: { [CONNECTION]: { botId: BUDDY, channel, createdAt, botContextId: BOTS[channel], ...extra } },
  }));
}

async function addBuddy(id: string): Promise<void> {
  await drizzle.insert(botProfiles).values({ id, displayName: id, createdAt: BEFORE, updatedAt: BEFORE }).onConflictDoNothing();
}

async function usedGroup(channel: Channel, name: string, at: number, options: {
  buddy?: string; archived?: boolean; memberSpokeAt?: number;
} = {}): Promise<void> {
  nextId += 1;
  const id = `task-${nextId}`;
  await addBuddy(options.buddy ?? BUDDY);
  await drizzle.insert(sessions).values({
    id, title: '项目群', source: 'bot', status: options.archived ? 'archived' : 'active', createdAt: at, updatedAt: at,
  } as typeof sessions.$inferInsert);
  await drizzle.insert(botSessionLinks).values({
    id: `link-${nextId}`, botId: options.buddy ?? BUDDY, sessionId: id, role: 'channel',
    routeKey: `im:${channel}:${BOTS[channel]}:g:${chat(channel, name)}`, createdAt: at,
    archivedAt: options.archived ? at : null,
  } as typeof botSessionLinks.$inferInsert);
  const senders = [{ isOwner: true, at }, ...(options.memberSpokeAt ? [{ isOwner: false, at: options.memberSpokeAt }] : [])];
  for (const sender of senders) {
    await drizzle.insert(messages).values({
      id: `${id}-${sender.isOwner}`, clientId: `${id}-${sender.isOwner}`, sessionId: id, role: 'user', content: '"hi"',
      agentMeta: JSON.stringify({ imSource: { im: channel, origin: { sender: { isOwner: sender.isOwner } } } }),
      createdAt: sender.at,
    } as typeof messages.$inferInsert);
  }
}

function groupEvent(channel: Channel, chatId: string, text: string, isOwner: boolean): IMMessageEvent {
  nextId += 1;
  return {
    channelName: channel,
    senderId: channel === 'imessage' ? chatId : `g/${encodeURIComponent(chatId)}`,
    chatId, contextId: BOTS[channel], messageId: `om_${nextId}`, text, invoked: true,
    speaker: { id: isOwner ? 'owner' : 'guest', name: isOwner ? 'owner' : 'guest', isOwner },
    attachments: [], unsupported: [],
  };
}

function fakeIm(channel: 'dingtalk' | 'imessage') {
  return {
    name: channel, botContextId: BOTS[channel],
    onCardAction: () => () => {},
    onMessage: (next: (event: IMMessageEvent) => unknown) => {
      deliver = async (event) => { await next(event); };
      return () => {};
    },
    getStatus: () => ({ kind: h.online ? 'connected' : 'error', appId: BOTS[channel] }),
    listChats: () => h.online ? [{ guid: chat(channel, 'old'), displayName: null }] : [],
    getOwnerUserId: () => 'owner',
    isGroup: (id: string) => id.includes(';+;'),
    groupAuthorization: () => h.online ? 'a'.repeat(64) : null,
    contextMedia: async () => ({ providedBy: [], unavailable: [], attachments: [] }),
    sendText: async () => ({}),
    sendMarkdownText: async () => ({}),
    reactToMessage: async () => null,
  };
}

async function connect(channel: Channel): Promise<void> {
  const options = { instanceKey: `${channel}#${CONNECTION}`, companionBotId: BUDDY, inboundSource: 'teammate' as const };
  if (channel === 'dingtalk') {
    const orchestrator = wireDingTalkOrchestrator(fakeIm(channel) as unknown as DingTalkIM, {} as never, options);
    closers.push(() => orchestrator.unregister());
    return;
  }
  if (channel === 'imessage') {
    const orchestrator = wireIMessageOrchestrator(
      fakeIm(channel) as unknown as BlueBubblesIM, {} as never, { ...options, connectionId: CONNECTION });
    closers.push(() => orchestrator.unregister());
    return;
  }
  const im = createBotImTransports({
    paths: { feishuMediaDir: h.root }, ipc: { broadcast: vi.fn() },
    secrets: { isAvailable: () => true, read: (key: string) => key.endsWith('owner_open_id') ? 'owner' : null, write: () => true },
  } as unknown as IMHost, { shouldAnnounceFeishuLifecycle: () => false } as never).createBotFeishuIM('test-', CONNECTION);
  const handled: unknown[] = [];
  const onMessage = im.onMessage.bind(im);
  im.onMessage = (next) => onMessage((event) => { handled.push(next(event)); });
  const orchestrator = wireFeishuOrchestrator(im, {} as never, {
    ...options,
    adapterPorts: {
      ensureWorkingDir: () => h.root, text: (key) => key, ui: createFeishuUiText((key) => key, (key) => key),
      log: { warn: vi.fn() }, contextFailureDetail: () => '', reportDeliveryFailure: async () => {},
    },
  });
  await runInScope(im.scope, async () => {
    ownerGuard.loadFromDisk();
    await feishuWs.start({ appId: BOTS.feishu, appSecret: 'fixture', service: 'feishu' }, { announceLifecycle: false });
    feishuWs.setBotOpenIdForTest('ou_bot');
  });
  deliver = async (event) => {
    await h.feishuHandlers['im.message.receive_v1']!({
      sender: { sender_id: { open_id: event.speaker!.id } },
      message: {
        message_id: event.messageId, chat_id: event.chatId, chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: event.text }), mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Cindy' }],
      },
    });
    await Promise.all(handled.splice(0));
  };
  closers.push(async () => {
    orchestrator.unregister();
    await im.dispose();
  });
}

const say = (channel: Channel, name: string, text: string, isOwner = false) =>
  deliver(groupEvent(channel, chat(channel, name), text, isOwner));
const stored = (channel: Channel, name: string, buddy = BUDDY) =>
  readImChatSettings(channel, imCompanionSettingsKey(BOTS[channel], buddy), chat(channel, name));

beforeEach(() => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-dedicated-members-'));
  h.answered = [];
  h.failQueries = false;
  h.online = true;
  h.afterBuddiesRead = null;
  closers = [];
  sqlite = new Database(':memory:');
  sqlite.exec([botProfiles, sessions, botSessionLinks, messages].map(tableSql).join(';'));
  const transport = {
    send: async (op: string, args?: unknown) => {
      if (h.failQueries) throw new Error('database unavailable');
      const { sql, params = [] } = args as { sql: string; params?: unknown[] };
      const stmt = sqlite.prepare(sql);
      if (op === 'query') return stmt.all(...(params as never[]));
      if (op === 'queryOne') return stmt.get(...(params as never[]));
      if (op === 'rawAll') {
        const rows = stmt.raw().all(...(params as never[]));
        if (sql.includes('from "bot_profiles"')) h.afterBuddiesRead?.();
        return rows;
      }
      if (op === 'rawGet') return stmt.raw().get(...(params as never[]));
      return stmt.run(...(params as never[]));
    },
    on: () => {}, onTerminated: () => {}, close: async () => {},
  } as unknown as DbTransport;
  drizzle = createDrizzleProxy(() => transport);
  h.client = { drizzle };
  storeTesting.resetCache();
  gateTesting.reset();
  activateImAccountBoundary();
});

afterEach(async () => {
  for (const close of closers) await close();
  sqlite.close();
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe.each(['dingtalk', 'feishu', 'imessage'] as const)('%s buddy connection after upgrading', (channel) => {
  it('answers members only in groups it served before the upgrade', async () => {
    saveConnection(channel, BEFORE);
    await usedGroup(channel, 'old', BEFORE);
    await usedGroup(channel, 'archived', BEFORE, { archived: true });
    await usedGroup(channel, 'off', BEFORE);
    writeImChatSettings(channel, imCompanionSettingsKey(BOTS[channel], BUDDY), chat(channel, 'off'), { members: false }, null);
    await connect(channel);

    await say(channel, 'new', 'new member');
    await say(channel, 'off', 'member of a closed group');
    await say(channel, 'old', 'owner', true);
    await say(channel, 'old', 'member');
    await say(channel, 'archived', 'member of an archived task');
    expect(h.answered).toEqual(['owner', 'member', 'member of an archived task']);
    expect(stored(channel, 'old')).toMatchObject({ members: true });
    expect(stored(channel, 'old')).not.toHaveProperty('memberPermission');
    expect(stored(channel, 'off')?.members).toBe(false);

    await usedGroup(channel, 'new', BEFORE);
    storeTesting.resetCache();
    gateTesting.reset();
    await say(channel, 'new', 'later');
    expect(h.answered).toHaveLength(3);
  });

  it('refuses members while the lookup fails and recovers on the next message', async () => {
    saveConnection(channel, BEFORE);
    await usedGroup(channel, 'old', BEFORE);
    await connect(channel);
    h.failQueries = true;
    await say(channel, 'old', 'refused');
    expect(h.answered).toEqual([]);
    h.failQueries = false;
    await say(channel, 'old', 'recovered');
    await say(channel, 'new', 'new member');
    expect(h.answered).toEqual(['recovered']);
  });
});

describe('which groups count as already open to members', () => {
  it('requires proof of a member answer for groups first used after the gate existed', async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'owner-only', AFTER);
    await usedGroup('dingtalk', 'answered', AFTER, { memberSpokeAt: AFTER + 1 });
    await connect('dingtalk');
    await say('dingtalk', 'owner-only', 'closed');
    await say('dingtalk', 'answered', 'open');
    expect(h.answered).toEqual(['open']);
  });

  it('does not open groups from an earlier setup for a connection added later', async () => {
    saveConnection('dingtalk', AFTER);
    await usedGroup('dingtalk', 'old', BEFORE, { memberSpokeAt: BEFORE + 1 });
    await connect('dingtalk');
    await say('dingtalk', 'old', 'closed');
    expect(h.answered).toEqual([]);
  });

  it('keeps a group closed when members were turned off before the bot moved to the buddy', async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'old', BEFORE);
    writeImChatSettings('dingtalk', BOTS.dingtalk, chat('dingtalk', 'old'), { members: false }, null);
    await connect('dingtalk');
    await say('dingtalk', 'old', 'closed');
    expect(h.answered).toEqual([]);
  });

  it('still records a group that only your own bot turned off for the same buddy', async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'old', BEFORE);
    const personal = { botId: () => 'ding-personal', connected: () => true };
    registerImChatSource('dingtalk', personal);
    closers.push(() => unregisterImChatSource('dingtalk', personal));
    writeImChatSettings('dingtalk', imCompanionSettingsKey('ding-personal', BUDDY), chat('dingtalk', 'old'), { members: false }, null);
    await connect('dingtalk');
    await say('dingtalk', 'old', 'member');
    expect(h.answered).toEqual(['member']);
  });

  it('never gives one buddy the groups of another', async () => {
    saveConnection('dingtalk', BEFORE, { botId: 'buddy-2' });
    await usedGroup('dingtalk', 'old', BEFORE);
    const gate = createPersonalGuestGate('dingtalk', () => 'paused', { companionBotId: 'buddy-2' });
    expect(await gate.admit(groupEvent('dingtalk', chat('dingtalk', 'old'), 'hi', false), async () => {})).toBe(false);
    expect(stored('dingtalk', 'old', 'buddy-2')).toBeNull();
  });

  it('leaves your own bot handed to a buddy unchanged', async () => {
    await usedGroup('dingtalk', 'old', BEFORE, { memberSpokeAt: BEFORE + 1 });
    const gate = createPersonalGuestGate('dingtalk', () => 'paused', { companionBotId: () => BUDDY });
    expect(await gate.admit(groupEvent('dingtalk', chat('dingtalk', 'old'), 'hi', false), async () => {})).toBe(false);
    expect(fs.existsSync(imChatSettingsFile('dingtalk'))).toBe(false);
  });

  it('writes nothing once the writer is no longer current and records on the next attempt', async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'old', BEFORE);
    await ensureImChatMembersSeeded('dingtalk', BOTS.dingtalk, BUDDY, () => { throw new Error('retired'); });
    expect(fs.existsSync(imChatSettingsFile('dingtalk'))).toBe(false);
    await ensureImChatMembersSeeded('dingtalk', BOTS.dingtalk, BUDDY);
    expect(stored('dingtalk', 'old')?.members).toBe(true);
  });

  it('does not reuse groups found for a connection that was replaced before they were saved', async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'old', BEFORE);
    await ensureImChatMembersSeeded('dingtalk', BOTS.dingtalk, BUDDY, () => { throw new Error('disk full'); });
    saveConnection('dingtalk', AFTER);
    await ensureImChatMembersSeeded('dingtalk', BOTS.dingtalk, BUDDY);
    expect(stored('dingtalk', 'old')).toBeNull();
  });
});

describe('a settings file whose structure is damaged', () => {
  const own = imCompanionSettingsKey(BOTS.dingtalk, BUDDY);
  const old = chat('dingtalk', 'old');
  const intact = { members: true };
  const save = (document: unknown): string => {
    const text = JSON.stringify(document);
    fs.writeFileSync(imChatSettingsFile('dingtalk'), text);
    storeTesting.resetCache();
    return text;
  };

  beforeEach(async () => {
    saveConnection('dingtalk', BEFORE);
    await usedGroup('dingtalk', 'old', BEFORE);
    await connect('dingtalk');
  });

  it.each<[string, unknown]>([
    ['bots is missing', { version: 1 }],
    ['bots is null', { version: 1, bots: null }],
    ['bots is a list', { version: 1, bots: [] }],
    ['the version is unknown', { version: 2, bots: {} }],
    ['a bot is null', { version: 1, bots: { [own]: null } }],
    ['a bot is a list', { version: 1, bots: { [own]: [] } }],
    ['another bot is damaged', { version: 1, bots: { [own]: { groups: { [chat('dingtalk', 'fine')]: intact } }, other: 'x' } }],
    ['a bot key is damaged', { version: 1, bots: { 'bad key': { groups: { [old]: { members: false } } } } }],
    ['the recorded marker is not a boolean', { version: 1, bots: { [own]: { groups: {}, seeded: 'yes' } } }],
    ['groups is missing', { version: 1, bots: { [own]: {} } }],
    ['groups is null', { version: 1, bots: { [own]: { groups: null } } }],
    ['groups is a list', { version: 1, bots: { [own]: { groups: [] } } }],
    ['a group is null', { version: 1, bots: { [own]: { groups: { [old]: null } } } }],
    ['a group is a list', { version: 1, bots: { [own]: { groups: { [old]: [] } } } }],
    ['a group key is damaged', { version: 1, bots: { [own]: { groups: { 'bad key': { members: false } } } } }],
    ['members is text', { version: 1, bots: { [own]: { groups: { [old]: { members: 'false' } } } } }],
    ['members is a number', { version: 1, bots: { [own]: { groups: { [old]: { members: 0, projectDir: '/tmp' } } } } }],
  ])('refuses members and leaves the file alone when %s', async (_case, document) => {
    const before = save(document);
    await say('dingtalk', 'old', 'member');
    await listImChatSettingsForUi('dingtalk', { connectionId: CONNECTION });
    await say('dingtalk', 'old', 'member again');
    expect(h.answered).toEqual([]);
    expect(fs.readFileSync(imChatSettingsFile('dingtalk'), 'utf8')).toBe(before);
  });

  it.each<[string, unknown]>([
    ['bots is null', { version: 1, bots: null }],
    ['a closed group is unreadable', { version: 1, bots: { [own]: { groups: { [old]: { members: 'false' } } } } }],
  ])('does not open the group after another group is saved when %s', async (_case, document) => {
    save(document);
    writeImChatSettings('dingtalk', own, chat('dingtalk', 'another'), { members: true }, null);
    writeImChatSettings('dingtalk', own, chat('dingtalk', 'another'), { membersPaused: false }, null);
    storeTesting.resetCache();
    gateTesting.reset();
    await say('dingtalk', 'old', 'member');
    await say('dingtalk', 'another', 'member of the saved group');
    expect(h.answered).toEqual(['member of the saved group']);

    writeImChatSettings('dingtalk', own, old, { members: true }, null);
    await say('dingtalk', 'old', 'opened by the user');
    expect(h.answered).toEqual(['member of the saved group', 'opened by the user']);
  });

  it('still records groups when saved entries have no member choice', async () => {
    save({ version: 1, bots: { [own]: { groups: {
      [old]: { projectDir: '/tmp' }, [chat('dingtalk', 'fine')]: { members: null, permissionMode: 'ask' },
    } } } });
    await say('dingtalk', 'old', 'member');
    expect(h.answered).toEqual(['member']);
    expect(stored('dingtalk', 'old')).toMatchObject({ members: true });
  });
});

describe('a group your own Feishu bot turned off for the same buddy', () => {
  async function personalBot(configuredBotId: string | null): Promise<void> {
    const personal = { botId: () => null, configuredBotId: () => configuredBotId, connected: () => false };
    registerImChatSource('feishu', personal);
    closers.push(() => unregisterImChatSource('feishu', personal));
    saveConnection('feishu', BEFORE);
    await usedGroup('feishu', 'old', BEFORE);
    writeImChatSettings('feishu', imCompanionSettingsKey('cli_personal', BUDDY), chat('feishu', 'old'), { members: false }, null);
    await connect('feishu');
    await say('feishu', 'old', 'member');
  }

  it('is still recorded for the separate bot while your own bot is offline', async () => {
    await personalBot('cli_personal');
    expect(h.answered).toEqual(['member']);
  });

  it('stays closed when your own bot is no longer configured', async () => {
    await personalBot(null);
    expect(h.answered).toEqual([]);
  });
});

describe('an iMessage group handed to another buddy', () => {
  const OTHER = 'buddy-2';
  const group = chat('imessage', 'old');

  const routeTo = (botId: string, revision: string): void =>
    saveConnection('imessage', BEFORE, { iMessageGroupRoutes: { [group]: {
      botId, revision, authorization: 'a'.repeat(64), replyMode: 'mention',
    } } });
  const setMembers = (members: boolean) =>
    saveImChatSettings('imessage', group, { members }, null, undefined, CONNECTION);
  const store = (buddy: string, members: boolean, botId = BOTS.imessage) =>
    writeImChatSettings('imessage', imCompanionSettingsKey(botId, buddy), group, { members }, null);

  async function handOver(from: string[]): Promise<void> {
    routeTo(OTHER, '0000000000d1');
    for (const buddy of [...from, OTHER]) await usedGroup('imessage', 'old', BEFORE, { buddy });
    const transport = { kind: 'imessage', im: fakeIm('imessage') } as unknown as BotImTransportInstance;
    closers.push(registerBotImChatSourceResolver((channel, id) => buildBotImConnectionChatSource({
      readRecord: readBotImConnection, live: () => transport, listKnownGroups: async () => [], setGroupActivation: async () => {},
    }, channel, id)));
    await connect('imessage');
  }

  it('stays closed when members were turned off while the connection was offline', async () => {
    await handOver([BUDDY]);
    h.online = false;
    const listed = await listImChatSettingsForUi('imessage', { connectionId: CONNECTION });
    expect(listed.chats.find((entry) => entry.chatId === group)?.members).toBe(true);
    await saveImChatSettings('imessage', group, { members: false }, null, undefined, CONNECTION);
    expect(stored('imessage', 'old')?.members).toBe(false);

    h.online = true;
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual([]);
    expect(stored('imessage', 'old', OTHER)?.members).not.toBe(true);
  });

  it('stays closed when members were turned off offline after the current buddy was already recorded', async () => {
    await handOver([BUDDY]);
    await listImChatSettingsForUi('imessage', { connectionId: CONNECTION });
    expect(stored('imessage', 'old', OTHER)?.members).toBe(true);
    h.online = false;
    await saveImChatSettings('imessage', group, { members: false }, null, undefined, CONNECTION);
    h.online = true;
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual([]);
  });

  it('stays closed when an earlier buddy in between had members turned off', async () => {
    await handOver([BUDDY, 'buddy-3']);
    writeImChatSettings('imessage', imCompanionSettingsKey(BOTS.imessage, 'buddy-3'), group, { members: false }, null);
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual([]);
  });

  it('keeps answering members when nobody turned them off', async () => {
    await handOver([BUDDY]);
    h.online = false;
    await listImChatSettingsForUi('imessage', { connectionId: CONNECTION });
    h.online = true;
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual(['member']);
    expect(stored('imessage', 'old', OTHER)).toMatchObject({ members: true });
  });

  it('stays closed when the group later returns to an earlier buddy or its buddy is deleted', async () => {
    await handOver([BUDDY]);
    await addBuddy('buddy-3');
    store('buddy-3', true);
    await listImChatSettingsForUi('imessage', { connectionId: CONNECTION });
    await setMembers(false);

    routeTo('buddy-3', '0000000000d2');
    await say('imessage', 'old', 'member after another handover');
    sqlite.prepare('delete from bot_profiles where id <> ?').run(BUDDY);
    saveConnection('imessage', BEFORE);
    await say('imessage', 'old', 'member after the buddy was deleted');
    expect(h.answered).toEqual([]);
  });

  it('stays closed for the main buddy that was never recorded once the buddy that closed it is deleted', async () => {
    await handOver([BUDDY]);
    await setMembers(false);
    sqlite.prepare('delete from bot_profiles where id = ?').run(OTHER);
    sqlite.prepare('delete from bot_session_links where bot_id = ?').run(OTHER);
    saveConnection('imessage', BEFORE);
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual([]);
  });

  it('opens again only for the buddy the user opened it under', async () => {
    await handOver([BUDDY]);
    await listImChatSettingsForUi('imessage', { connectionId: CONNECTION });
    h.online = false;
    await setMembers(false);
    await setMembers(true);
    h.online = true;
    await say('imessage', 'old', 'opened while offline');
    expect(h.answered).toEqual([]);
    await setMembers(false);
    await setMembers(true);
    await say('imessage', 'old', 'opened while connected');
    expect(h.answered).toEqual(['opened while connected']);
    expect(stored('imessage', 'old')?.members).toBe(false);
  });

  it('does not open under an earlier buddy after being closed and opened again under the main buddy', async () => {
    await handOver([BUDDY]);
    saveConnection('imessage', BEFORE);
    await setMembers(false);
    await setMembers(true);
    await say('imessage', 'old', 'main buddy');
    routeTo(OTHER, '0000000000d2');
    await say('imessage', 'old', 'earlier buddy');
    expect(h.answered).toEqual(['main buddy']);
  });

  it('leaves the same group on another connection unchanged', async () => {
    await handOver([BUDDY]);
    store(BUDDY, true, 'imsg_other');
    store(OTHER, true, 'imsg_other');
    await setMembers(false);
    for (const buddy of [BUDDY, OTHER]) {
      expect(readImChatSettings('imessage', imCompanionSettingsKey('imsg_other', buddy), group)?.members).toBe(true);
    }
  });

  it('asks to retry instead of missing a buddy that took the group while it was being closed', async () => {
    await handOver([BUDDY]);
    h.afterBuddiesRead = () => {
      h.afterBuddiesRead = null;
      sqlite.prepare("insert into bot_profiles (id, display_name, created_at, updated_at) values ('buddy-3', 'buddy-3', 1, 1)").run();
      store('buddy-3', true);
      routeTo(OTHER, '0000000000d3');
    };
    await expect(setMembers(false)).rejects.toThrow('not configured');
    await setMembers(false);
    for (const buddy of [BUDDY, OTHER, 'buddy-3']) expect(stored('imessage', 'old', buddy)?.members).toBe(false);
  });

  it('stays closed after the buddy it was turned off under is deleted', async () => {
    await handOver([BUDDY]);
    store(OTHER, false);
    await removeDelegatedIMessageGroups(OTHER);
    sqlite.prepare('delete from bot_session_links where bot_id = ?').run(OTHER);
    sqlite.prepare('delete from bot_profiles where id = ?').run(OTHER);
    expect(readBotImConnection(CONNECTION)).toMatchObject({ botId: BUDDY, createdAt: BEFORE });
    expect(readBotImConnection(CONNECTION)).not.toHaveProperty('iMessageGroupRoutes');
    expect(stored('imessage', 'old', OTHER)?.members).toBe(false);

    await say('imessage', 'old', 'member after the group returned to the main buddy');
    await addBuddy('buddy-new');
    routeTo('buddy-new', '0000000000d2');
    await say('imessage', 'old', 'member after a handover to a new buddy');
    expect(h.answered).toEqual([]);
    expect(stored('imessage', 'old')?.members).not.toBe(true);
    expect(stored('imessage', 'old', 'buddy-new')?.members).not.toBe(true);
  });

  it('still records the group when only another connection turned it off', async () => {
    await handOver([BUDDY]);
    const file = path.join(h.root, 'bot-im-connections.json');
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    document.connections['0000000000c2'] = { botId: BUDDY, channel: 'imessage', createdAt: BEFORE, botContextId: 'imsg_other' };
    fs.writeFileSync(file, JSON.stringify(document));
    store(BUDDY, false, 'imsg_other');
    await say('imessage', 'old', 'member');
    expect(h.answered).toEqual(['member']);
  });

  it('records the closed group for the main buddy even when its saved groups are full', async () => {
    await handOver([]);
    store(BUDDY, true);
    const file = imChatSettingsFile('imessage');
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    document.bots[imCompanionSettingsKey(BOTS.imessage, BUDDY)] = { groups: Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [chat('imessage', `full-${index}`), { members: true }])) };
    fs.writeFileSync(file, JSON.stringify(document));
    storeTesting.resetCache();
    await setMembers(false);
    expect(stored('imessage', 'old')?.members).toBe(false);
    expect(stored('imessage', 'full-499')?.members).toBe(true);
  });
});
