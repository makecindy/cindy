import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import type { DingTalkIM, IMMessageEvent } from '@cindy/im';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbTransport } from '../../../localDb/client/DbTransport.js';

const h = vi.hoisted(() => ({
  root: '',
  failQueries: false,
  client: null as { drizzle: unknown } | null,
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

import { createDrizzleProxy } from '../../../localDb/client/drizzleProxy';
import { sessions } from '../../../localDb/schema';
import { activateImAccountBoundary } from '../../accountBoundary';
import { buildDingTalkAdapter } from '../../dingtalk/adapter';
import { DINGTALK_PERSONAL_GROUP_WINDOW } from '../channelGroupWindow';
import { __testing as storeTesting, imChatSettingsFile, readImChatSettings, writeImChatSettings } from '../chatSettingsStore';
import { imChatEntriesOfWindow, registerImChatSource, unregisterImChatSource, type ImChatSource } from '../chatSources';
import { __testing as gateTesting, createPersonalGuestGate } from '../guestGate';
import { createMessageHandler } from '../messageHandler';
import type { ImSlashHandlers } from '../slashCommands';
import type { ImTurnRunner } from '../turnRunner';

const BOT = 'ding1';
const OLD = 'cid-old';
const NEW = 'cid-new';
const lane = (chatId: string) => `g/${encodeURIComponent(chatId)}`;

const source: ImChatSource = {
  botId: () => BOT,
  connected: () => true,
  known: async (botId) => imChatEntriesOfWindow(await DINGTALK_PERSONAL_GROUP_WINDOW.listKnownGroups(botId)),
};

function schemaSql(): string {
  const config = getTableConfig(sessions);
  const columns = config.columns.map((col) => {
    const value = col.default;
    const fallback = value === undefined || typeof value === 'object'
      ? '' : ` DEFAULT ${typeof value === 'string' ? `'${value}'` : Number(value)}`;
    return `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}${col.notNull ? ' NOT NULL' : ''}${fallback}`;
  });
  const dir = path.resolve(__dirname, '../../../../../drizzle');
  const migrations = ['0083_', '0086_', '0087_', '0088_', '0136_'].map((prefix) =>
    fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith(prefix))!), 'utf8'));
  return [`CREATE TABLE "${config.name}" (${columns.join(', ')})`, ...migrations]
    .join(';\n').replaceAll('--> statement-breakpoint', ';');
}

function singleWorkerTransport(sqlite: InstanceType<typeof Database>): DbTransport {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    send: (op: string, args?: unknown) => {
      const { sql, params = [] } = args as { sql: string; params?: unknown[] };
      const result = tail.then(() => new Promise((resolve) => setImmediate(resolve))).then(() => {
        if (h.failQueries) throw new Error('database unavailable');
        const stmt = sqlite.prepare(sql);
        if (op === 'query') return stmt.all(...(params as never[]));
        if (op === 'queryOne') return stmt.get(...(params as never[]));
        if (op === 'rawAll') return stmt.raw().all(...(params as never[]));
        if (op === 'rawGet') return stmt.raw().get(...(params as never[]));
        return stmt.run(...(params as never[]));
      });
      tail = result.catch(() => undefined);
      return result;
    },
    on: () => {},
    onTerminated: () => {},
    close: async () => {},
  } as unknown as DbTransport;
}

let answered: string[];
let notices: string[];
let deliver: (event: IMMessageEvent) => Promise<void>;
let sqlite: InstanceType<typeof Database>;

function connect(): void {
  let handler!: (event: IMMessageEvent) => unknown;
  const im = {
    name: 'dingtalk',
    onMessage: (next: typeof handler) => { handler = next; return () => {}; },
    getStatus: () => ({ kind: 'connected', appId: BOT }),
    getOwnerUserId: () => 'owner',
    sendText: async () => ({}),
    sendMarkdownText: async (_lane: string, text: string) => { notices.push(text); },
    reactToMessage: async () => null,
  } as unknown as DingTalkIM;
  const turnRunner = {
    runAgentTurn: async (args: { text: string }) => { answered.push(args.text); },
    persistInboundUserMessageEarly: async () => null,
  } as unknown as ImTurnRunner;
  createMessageHandler(buildDingTalkAdapter(im, {} as never), {} as ImSlashHandlers, turnRunner, {
    guestGate: createPersonalGuestGate('dingtalk', () => 'paused'),
  })(im);
  deliver = async (event) => { await handler(event); };
}

let nextId = 0;
function say(chatId: string, text: string, isOwner = false): Promise<void> {
  nextId += 1;
  return deliver({
    channelName: 'dingtalk',
    senderId: lane(chatId),
    chatId,
    contextId: BOT,
    messageId: `m${nextId}`,
    text,
    invoked: true,
    speaker: { id: isOwner ? 'owner' : 'guest', name: isOwner ? 'owner' : 'guest', isOwner },
    attachments: [],
    unsupported: [],
  });
}

const usedBefore = (chatId: string) => DINGTALK_PERSONAL_GROUP_WINDOW.record({
  botId: BOT, chatId, threadId: '', messageId: `before-${chatId}`, author: { name: 'guest' }, text: 'before', sentAt: 1,
});
const members = (chatId: string) => readImChatSettings('dingtalk', BOT, chatId)?.members ?? null;

beforeEach(() => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-guest-gate-seeding-'));
  h.failQueries = false;
  sqlite = new Database(':memory:');
  sqlite.exec(schemaSql());
  const transport = singleWorkerTransport(sqlite);
  h.client = { drizzle: createDrizzleProxy(() => transport) };
  gateTesting.reset();
  storeTesting.resetCache();
  registerImChatSource('dingtalk', source);
  activateImAccountBoundary();
  answered = [];
  notices = [];
  connect();
});

afterEach(() => {
  unregisterImChatSource('dingtalk', source);
  sqlite.close();
  fs.rmSync(h.root, { recursive: true, force: true });
});

describe('dingtalk member access on first contact', () => {
  it('keeps a new group closed when a member speaks before anything was recorded', async () => {
    await say(NEW, 'first');
    await say(NEW, 'second');
    expect(answered).toEqual([]);
    expect(members(NEW)).toBeNull();

    gateTesting.reset();
    storeTesting.resetCache();
    await say(NEW, 'after restart');
    expect(answered).toEqual([]);
  });

  it('keeps a new group closed to members after the owner speaks there first', async () => {
    await say(NEW, '', true);
    expect(answered).toEqual(['']);
    await say(NEW, 'member');
    expect(answered).toEqual(['']);
    expect(members(NEW)).toBeNull();
  });

  it('keeps groups used before the upgrade open and leaves explicit choices alone', async () => {
    await usedBefore(OLD);
    await usedBefore('cid-off');
    writeImChatSettings('dingtalk', BOT, 'cid-off', { members: false }, null);
    await (h.client!.drizzle as ReturnType<typeof createDrizzleProxy>).insert(sessions).values({
      id: 'dingtalk_task', title: 'task', source: 'dingtalk', imBotContextId: BOT, imUserId: lane('cid-task'),
      createdAt: 1, updatedAt: 1,
    } as typeof sessions.$inferInsert);

    await Promise.all([say(NEW, 'new'), say('cid-off', 'off'), say(OLD, 'old'), say('cid-task', 'task')]);
    expect([...answered].sort()).toEqual(['old', 'task']);
    expect([OLD, 'cid-task', 'cid-off', NEW].map(members)).toEqual([true, true, false, null]);
  });

  it('keeps message order and the consecutive count while the first lookup is still running', async () => {
    await usedBefore(OLD);
    const first = Array.from({ length: 9 }, (_, i) => `a${i}`);
    const later = Array.from({ length: 11 }, (_, i) => `b${i}`);
    await Promise.all([
      ...first.map((text) => say(OLD, text)),
      say(OLD, 'owner', true),
      ...later.map((text) => say(OLD, text)),
    ]);
    expect(answered).toEqual([...first, 'owner', ...later.slice(0, 10)]);
    expect(notices).toEqual(['paused']);
  });

  it('counts concurrent admissions once each and lets the owner reset them in arrival order', async () => {
    await usedBefore(OLD);
    const gate = createPersonalGuestGate('dingtalk', () => 'paused');
    const event = (isOwner: boolean) => ({
      contextId: BOT, senderId: lane(OLD), speaker: { id: 'x', name: '', isOwner },
    }) as IMMessageEvent;
    const notify = vi.fn(async () => {});
    const before = Array.from({ length: 9 }, () => gate.admit(event(false), notify));
    const reset = gate.ownerSpoke(event(true));
    const after = Array.from({ length: 11 }, () => gate.admit(event(false), notify));
    await reset;
    expect(await Promise.all(before)).toEqual(Array(9).fill(true));
    expect(await Promise.all(after)).toEqual([...Array(10).fill(true), false]);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('answers no member while the lookup fails and retries on the next message', async () => {
    await usedBefore(OLD);
    writeImChatSettings('dingtalk', BOT, 'cid-on', { members: true }, null);
    h.failQueries = true;
    await say(OLD, 'refused');
    await say('cid-on', 'chosen by the owner');
    expect(answered).toEqual(['chosen by the owner']);

    h.failQueries = false;
    await say(OLD, 'retried');
    await say(NEW, 'new');
    expect(answered).toEqual(['chosen by the owner', 'retried']);
  });

  it('does not count a group the owner used after an unsaved lookup as an earlier one', async () => {
    await usedBefore(OLD);
    const file = imChatSettingsFile('dingtalk');
    fs.writeFileSync(file, 'not json');
    await say(NEW, '', true);
    await say(OLD, 'refused');
    expect(answered).toEqual(['']);

    fs.rmSync(file);
    await say(NEW, 'member');
    await say(OLD, 'old');
    expect(answered).toEqual(['', 'old']);
    expect([OLD, NEW].map(members)).toEqual([true, null]);
  });
});
