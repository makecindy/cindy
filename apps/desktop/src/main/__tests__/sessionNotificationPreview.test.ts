import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { sessions, botProfiles, messages, botSessionLinks } from '../localDb/schema';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { LIVE_BLACK_CAT_AVATAR } from '../../shared/botAvatarValue';
import { createIpcError } from '../../shared/ipc-errors';
import { buildSessionNotifyPayload } from '../device-link/mobileNotify';
import type { DbClient } from '../localDb/client/DbClient';
import { setCurrentDbClient, clearCurrentDbClient } from '../localDb/client/current';
import {
  configureSessionNotificationPreviewHostReader,
  readBotNotificationIdentity,
  readScheduleNotificationTeammate,
  readSessionNotificationPreview,
} from '../localDb/sessionNotificationPreview';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger', () => ({ createLogger: () => ({ warn }) }));

let sqlite: Database.Database;
let client: DbClient;
beforeEach(() => {
  warn.mockClear();
  sqlite = new Database(':memory:');
  for (const table of [sessions, botProfiles, messages, botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map((column) => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite);
  db.insert(sessions).values({ id: 'main', createdAt: 0, updatedAt: 0, source: 'bot', activeTurnStartedAt: 100, lastTurnEndedAt: 200 }).run();
  db.insert(botProfiles).values({ id: 'bot-1', createdAt: 0, updatedAt: 0, displayName: 'Cindy' }).run();
  db.insert(botSessionLinks).values({ id: 'link-1', createdAt: 0, sessionId: 'main', botId: 'bot-1', role: 'canonical' }).run();
  client = { drizzle: db } as unknown as DbClient;
  setCurrentDbClient(client, 'test-user');
});
afterEach(() => {
  configureSessionNotificationPreviewHostReader(null);
  clearCurrentDbClient(client);
  sqlite.close();
});
function add(id: string, role: string, content: string, createdAt: number, meta = {}) {
  sqlite.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, id, 'main', role, content, createdAt, JSON.stringify(meta));
}
it.each([
  { avatar: '🤖', expected: { kind: 'symbol', value: '🤖' } },
  { avatar: 'cindy://avatar/preset/dash', expected: { kind: 'preset', value: 'dash' } },
])('reads canonical teammate identity ($avatar) and this turn final from the durable transcript', async ({ avatar, expected }) => {
  drizzle(sqlite).update(botProfiles).set({ avatar }).run();
  add('final-2', 'assistant', '**完成**', 150, { turnCompleted: true, assistantPhase: 'final_answer' });
  expect(await readSessionNotificationPreview('main')).toEqual({ teammateName: 'Cindy', teammateBotId: 'bot-1', teammateAvatar: expected, reply: { clientId: 'final-2', text: '**完成**' }, eventId: 'turn:100:200' });
});
it('updates only the notification portrait when a teammate switches to the live cat and back', async () => {
  add('final', 'assistant', 'Ready', 150, { turnCompleted: true, assistantPhase: 'final_answer' });
  const notify = async (avatar: string) => {
    drizzle(sqlite).update(botProfiles).set({ avatar }).run();
    const preview = await readSessionNotificationPreview('main');
    return buildSessionNotifyPayload({
      sessionId: 'main', selfDeviceId: 'desktop', kind: 'done', title: preview.teammateName ?? '',
      fallbackBody: 'Done', detail: preview.reply?.text, teammateBotId: preview.teammateBotId,
      teammateAvatar: preview.teammateAvatar, linkToTeammate: preview.linkToTeammate,
    });
  };
  const preset = 'cindy://avatar/preset/dash';
  const before = await notify(preset);
  expect(before).toMatchObject({ title: 'Cindy', body: 'Ready', sender: { avatar: { kind: 'preset', value: 'dash' } } });
  expect(await notify(LIVE_BLACK_CAT_AVATAR)).toEqual({
    ...before, sender: { ...before.sender, avatar: { kind: 'jpeg', value: expect.any(String) } },
  });
  expect(await readSessionNotificationPreview('main', false)).not.toHaveProperty('teammateAvatar');
  expect(await notify(preset)).toEqual(before);
});
it('suppresses an old idle event after a new input started', async () => {
  drizzle(sqlite).update(sessions).set({ activeTurnStartedAt: 300 }).run();
  expect(await readSessionNotificationPreview('main')).toEqual({ teammateName: 'Cindy', teammateBotId: 'bot-1', teammateAvatar: { kind: 'symbol', value: '🤖' }, suppress: true });
});
it('does not reuse an older final in a tool-only completed turn', async () => {
  add('old', 'assistant', 'Old answer', 10, { turnCompleted: true });
  expect(await readSessionNotificationPreview('main')).toEqual({ teammateName: 'Cindy', teammateBotId: 'bot-1', teammateAvatar: { kind: 'symbol', value: '🤖' }, reply: undefined, eventId: 'turn:100:200' });
});
it('uses insertion order for a tool and final arriving in the same millisecond', async () => {
  add('z-tool', 'tool_result', 'tool output', 150);
  add('a-final', 'assistant', 'Current answer', 150, { turnCompleted: true, assistantPhase: 'final_answer' });
  expect(await readSessionNotificationPreview('main')).toMatchObject({ reply: { clientId: 'a-final', text: 'Current answer' } });
  add('0-next-tool', 'tool_use', 'next action', 150);
  expect(await readSessionNotificationPreview('main')).toHaveProperty('reply', undefined);
});
it('keeps completion identity stable before and after the final reply is persisted', async () => {
  const before = await readSessionNotificationPreview('main', false);
  add('final-2', 'assistant', 'Finished', 150, { turnCompleted: true });
  const after = await readSessionNotificationPreview('main');
  expect(before).toEqual({ teammateName: 'Cindy', teammateBotId: 'bot-1', eventId: 'turn:100:200' });
  expect(after.eventId).toBe(before.eventId);
  expect(after.reply?.text).toBe('Finished');
});

it('does not preview a final reply removed by rewind', async () => {
  add('removed', 'assistant', 'Retracted private answer', 150, { turnCompleted: true });
  sqlite.exec("UPDATE messages SET rewind_at = 201 WHERE client_id = 'removed'");
  expect((await readSessionNotificationPreview('main')).reply).toBeUndefined();
});

it('reads bot notification identity by id and skips deleting bots', async () => {
  drizzle(sqlite).update(botProfiles).set({ avatar: 'cindy://avatar/preset/cindy' }).run();
  expect(await readBotNotificationIdentity('bot-1')).toEqual({
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'cindy' },
  });
  expect(await readBotNotificationIdentity('missing')).toBeUndefined();
  drizzle(sqlite).update(botProfiles).set({ status: 'deleting' }).run();
  expect(await readBotNotificationIdentity('bot-1')).toBeUndefined();
});

it('resolves schedule teammate identity from botId, linked session, canonical workingDir, and bot workspace path', async () => {
  const db = drizzle(sqlite);
  db.update(sessions).set({ workingDir: '/tmp/owners/o1/bots/bot-1/workspace' }).run();
  db.update(botProfiles).set({ avatar: 'cindy://avatar/preset/lizi', canonicalSessionId: 'main' }).run();

  expect(await readScheduleNotificationTeammate({ botId: 'bot-1' })).toEqual({
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'lizi' },
  });
  expect(await readScheduleNotificationTeammate({ sessionId: 'main' })).toEqual({
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'lizi' },
  });
  expect(await readScheduleNotificationTeammate({
    sessionId: 'sched-run-1',
    workingDir: '/tmp/owners/o1/bots/bot-1/workspace/',
  })).toEqual({
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'lizi' },
  });

  db.insert(botProfiles).values({
    id: 'bot-2',
    createdAt: 0,
    updatedAt: 0,
    displayName: 'Filo',
    avatar: '🦊',
  }).run();
  expect(await readScheduleNotificationTeammate({
    sessionId: 'sched-run-2',
    workingDir: '/tmp/owners/o1/bots/bot-2/workspace',
  })).toEqual({
    teammateBotId: 'bot-2',
    teammateAvatar: { kind: 'symbol', value: '🦊' },
  });
  expect(await readScheduleNotificationTeammate({
    sessionId: 'sched-project',
    workingDir: '/tmp/projects/regular-repo',
  })).toBeUndefined();

  db.insert(sessions).values({
    id: 'main-2',
    createdAt: 0,
    updatedAt: 0,
    source: 'bot',
    workingDir: '/tmp/shared-dir',
  }).run();
  db.update(sessions).set({ workingDir: '/tmp/shared-dir' }).run();
  db.update(botProfiles).set({ canonicalSessionId: 'main-2' }).run();
  expect(await readScheduleNotificationTeammate({
    sessionId: 'sched-ambiguous',
    workingDir: '/tmp/shared-dir',
  })).toBeUndefined();
});

it('resolves teammate identity and avatar for companion DM thread and routine sessions while skipping archived links', async () => {
  const db = drizzle(sqlite);
  db.update(botProfiles).set({ avatar: 'cindy://avatar/preset/cindy' }).run();
  db.insert(sessions).values([
    { id: 'thread-1', createdAt: 0, updatedAt: 0, source: 'bot', activeTurnStartedAt: 100, lastTurnEndedAt: 200 },
    { id: 'routine-1', createdAt: 0, updatedAt: 0, source: 'bot', activeTurnStartedAt: 100, lastTurnEndedAt: 200 },
    { id: 'archived-thread', createdAt: 0, updatedAt: 0, source: 'bot', activeTurnStartedAt: 100, lastTurnEndedAt: 200 },
  ]).run();
  db.insert(botSessionLinks).values([
    { id: 'link-thread', createdAt: 0, sessionId: 'thread-1', botId: 'bot-1', role: 'thread' },
    { id: 'link-routine', createdAt: 0, sessionId: 'routine-1', botId: 'bot-1', role: 'routine' },
    { id: 'link-archived', createdAt: 0, sessionId: 'archived-thread', botId: 'bot-1', role: 'thread', archivedAt: 150 },
  ]).run();
  sqlite.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('t-msg', 't-msg', 'thread-1', 'assistant', '话题已处理完成', 150, JSON.stringify({ turnCompleted: true }));

  expect(await readSessionNotificationPreview('thread-1')).toEqual({
    teammateName: 'Cindy',
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'cindy' },
    linkToTeammate: false,
    reply: { clientId: 't-msg', text: '话题已处理完成' },
    eventId: 'turn:100:200',
  });
  expect(await readSessionNotificationPreview('routine-1', false, true)).toEqual({
    teammateName: 'Cindy',
    teammateBotId: 'bot-1',
    teammateAvatar: { kind: 'preset', value: 'cindy' },
    linkToTeammate: false,
    eventId: 'turn:100:200',
  });
  expect(await readSessionNotificationPreview('archived-thread', false, true)).toEqual({
    eventId: 'turn:100:200',
  });
});

it('carries the topic root only while that topic can be opened', async () => {
  const db = drizzle(sqlite);
  setCurrentDbClient(client = { ...client, query: async (query: string, params: unknown[]) => sqlite.prepare(query).all(...params) } as unknown as DbClient, 'test-user');
  db.update(botProfiles).set({ canonicalSessionId: 'main', status: 'active' }).run();
  db.insert(sessions).values({ id: 'topic', createdAt: 0, updatedAt: 0, source: 'bot', status: 'active', activeTurnStartedAt: 100, lastTurnEndedAt: 200 }).run();
  db.insert(botSessionLinks).values({ id: 'link-topic', createdAt: 0, sessionId: 'topic', botId: 'bot-1', role: 'thread', routeKey: 'dm-thread:main:root-1' }).run();
  add('root-1', 'user', 'Root question', 50);
  expect((await readSessionNotificationPreview('topic')).threadRoot).toEqual({ rootSessionId: 'main', rootClientId: 'root-1' });
  expect(await readSessionNotificationPreview('main')).not.toHaveProperty('threadRoot');
  sqlite.exec("UPDATE messages SET rewind_at = 60 WHERE client_id = 'root-1'");
  expect(await readSessionNotificationPreview('topic')).not.toHaveProperty('threadRoot');
});

it.each([
  { id: 'other', canonicalSessionId: 'main' },
  { id: 'bot', canonicalSessionId: 'main', status: 'deleting' },
  { id: 'bot', canonicalSessionId: 'other' },
  { id: 'bot', sessions: [{ id: 'main', role: 'thread', threadLinkArchived: true }] },
])('requires a current Host session link for a direct companion lookup (%j)', async bot => {
  clearCurrentDbClient(client);
  configureSessionNotificationPreviewHostReader({
    readSession: async id => ({ id, source: 'bot', companion: { id: 'bot' } }),
    readBot: async () => bot,
    listBots: async () => [{ id: 'bot', canonicalSessionId: 'main' }],
    listMessages: async () => [],
  });
  expect(await readSessionNotificationPreview('main')).toEqual({});
});

it('uses only the linked companion from the list on a Host without individual profile reads', async () => {
  clearCurrentDbClient(client);
  configureSessionNotificationPreviewHostReader({
    readSession: async id => ({ id, source: 'bot', companion: { id: 'bot' } }),
    readBot: async () => { throw createIpcError('UNSUPPORTED_CAPABILITY', 'missing route'); },
    listBots: async () => [
      { id: 'other', canonicalSessionId: 'main' },
      { id: 'bot', canonicalSessionId: 'main', name: 'Mochi', avatar: '🐱' },
    ],
    listMessages: async () => [],
  });
  expect(await readSessionNotificationPreview('main')).toEqual({
    teammateBotId: 'bot', teammateName: 'Mochi', teammateAvatar: { kind: 'symbol', value: '🐱' },
  });
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  { failure: new SyntaxError('private response'), code: 'INVALID_JSON' },
  { failure: new TypeError('private endpoint'), code: 'FETCH_FAILED' },
  { failure: new DOMException('private deadline', 'TimeoutError'), code: 'TIMEOUT' },
  { failure: createIpcError('PERMISSION_DENIED', 'private reason'), code: 'PERMISSION_DENIED' },
  { failure: Object.assign(new Error('private body'), { code: 'PRIVATE_VALUE' }), code: 'REQUEST_FAILED' },
  { failure: 'private thrown value', code: 'REQUEST_FAILED' },
  { failure: createIpcError('NOT_FOUND', 'missing companion'), code: null },
  { failure: new DOMException('cancelled', 'AbortError'), code: null },
])('reports only a controlled readBot failure before the list fallback ($code)', async ({ failure, code }) => {
  clearCurrentDbClient(client);
  const listBots = vi.fn(async () => [{ id: 'bot', avatar: '🐱' }]);
  configureSessionNotificationPreviewHostReader({
    readSession: async () => null,
    readBot: async () => { throw failure; },
    listBots,
    listMessages: async () => [],
  });
  expect(await readBotNotificationIdentity('bot')).toEqual({
    teammateBotId: 'bot', teammateAvatar: { kind: 'symbol', value: '🐱' },
  });
  expect(listBots).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls).toEqual(code ? [[`Host notification preview fallback stage=readBot code=${code}`]] : []);
  if (code) expect(warn).toHaveBeenCalledBefore(listBots);
});

it.each([[0, true], [undefined, false]])('carries the topic root from the Host only when it reports topic activity (%s)', async (unreadCount, opens) => {
  clearCurrentDbClient(client);
  const threadRoot = { rootSessionId: 'host-main', rootClientId: 'root-1' };
  configureSessionNotificationPreviewHostReader({
    readSession: async id => ({ id, source: 'bot', activeTurnStartedAt: 500, lastTurnEndedAt: 600, clearedAt: null }),
    listBots: async () => [{ id: 'bot-host', name: 'Mochi', avatar: '', status: 'active', canonicalSessionId: 'host-main',
      sessions: [{ id: 'host-topic', role: 'thread', threadRoot, unreadCount }] }],
    listMessages: async () => [],
  });
  expect((await readSessionNotificationPreview('host-topic')).threadRoot).toEqual(opens ? threadRoot : undefined);
});

it('reads companion identity, avatar, and reply preview from the Host reader in hostClientMode when no local DbClient exists', async () => {
  clearCurrentDbClient(client);
  let replyContent: unknown = '已经帮你整理好了';
  configureSessionNotificationPreviewHostReader({
    async readSession(sessionId) {
      if (sessionId !== 'host-thread' && sessionId !== 'host-main') return null;
      return {
        id: sessionId,
        source: 'bot',
        activeTurnStartedAt: 500,
        lastTurnEndedAt: 600,
        clearedAt: null,
      };
    },
    async listBots() {
      return [{
        id: 'bot-host',
        name: 'Mochi',
        avatar: 'cindy://avatar/preset/dash',
        status: 'active',
        canonicalSessionId: 'host-main',
        workingDir: '/tmp/owners/o1/bots/bot-host/workspace',
        sessions: [
          { id: 'host-main', role: 'canonical' },
          { id: 'host-thread', role: 'thread' },
        ],
      }];
    },
    async listMessages(sessionId) {
      if (sessionId !== 'host-thread' && sessionId !== 'host-main') return [];
      return [{
        clientId: 'host-reply-1',
        role: 'assistant',
        content: replyContent,
        createdAt: new Date(550).toISOString(),
        agentMeta: { turnCompleted: true },
      }];
    },
  });

  expect(await readSessionNotificationPreview('host-main')).toEqual({
    teammateName: 'Mochi',
    teammateBotId: 'bot-host',
    teammateAvatar: { kind: 'preset', value: 'dash' },
    reply: { clientId: 'host-reply-1', text: '已经帮你整理好了' },
    eventId: 'turn:500:600',
  });
  expect(await readSessionNotificationPreview('host-thread')).toEqual({
    teammateName: 'Mochi',
    teammateBotId: 'bot-host',
    teammateAvatar: { kind: 'preset', value: 'dash' },
    linkToTeammate: false,
    reply: { clientId: 'host-reply-1', text: '已经帮你整理好了' },
    eventId: 'turn:500:600',
  });
  for (const jsonText of ['{"result":"ok"}', '[1,2,3]', 'true']) {
    replyContent = jsonText;
    expect((await readSessionNotificationPreview('host-thread')).reply).toEqual({
      clientId: 'host-reply-1',
      text: jsonText,
    });
  }
  expect(await readBotNotificationIdentity('bot-host')).toEqual({
    teammateBotId: 'bot-host',
    teammateAvatar: { kind: 'preset', value: 'dash' },
  });
  expect(await readScheduleNotificationTeammate({
    sessionId: 'host-thread',
  })).toEqual({
    teammateBotId: 'bot-host',
    teammateAvatar: { kind: 'preset', value: 'dash' },
  });
});
