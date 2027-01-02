import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBetterSqliteDatabase } from '../../betterSqliteFactory.js';
import { createDbClientForHandle } from '../../client/createDbClientForHandle.js';
import { extractMessagePreview } from '../../mapper.js';
import * as schema from '../../schema.js';
import { clampBotTopicReadAt, mergeBotReadPositions, readBotProfileProjection, readBotTopicActivity, readLastReadAtMap } from '../botDirectoryCore.js';

let raw: ReturnType<typeof createBetterSqliteDatabase>;
let store: ReturnType<typeof open>;
const running = new Set<string>();

function open() {
  return drizzle(raw, { schema });
}

function addTopic(id: string, createdAt = 20) {
  store.insert(schema.sessions).values({ id, title: id, source: 'bot', status: 'active', createdAt, updatedAt: createdAt }).run();
  store.insert(schema.botSessionLinks).values({ id: `link-${id}`, botId: 'bot', sessionId: id, role: 'thread', createdAt,
    routeKey: `dm-thread:main:root-${id}` }).run();
  store.insert(schema.messages).values({ id: `root-${id}`, clientId: `root-${id}`, sessionId: 'main', createdAt,
    role: 'user', content: JSON.stringify({ text: 'root' }) }).run();
}

function say(sessionId: string, createdAt: number, text: string, agentMeta: object | null = { turnCompleted: true },
  role: typeof schema.messages.$inferInsert.role = 'assistant', id = `${sessionId}-${createdAt}-${text}`) {
  store.insert(schema.messages).values({ id, clientId: id, sessionId, createdAt, role,
    content: role === 'user' ? JSON.stringify({ text }) : JSON.stringify(text), agentMeta: agentMeta && JSON.stringify(agentMeta) }).run();
}

beforeEach(() => {
  raw = createBetterSqliteDatabase(':memory:');
  running.clear();
  store = open();
  for (const table of [schema.sessions, schema.messages, schema.botSessionLinks, schema.botProfiles,
    schema.botProfileVersions, schema.botRuntimeSnapshots]) {
    const { name, columns } = getTableConfig(table);
    raw.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
  }
  raw.exec('CREATE INDEX idx_messages_session_created ON messages(session_id, created_at)');
  store.insert(schema.botProfiles).values({ id: 'bot', displayName: 'Sora', status: 'active', currentVersion: 1,
    canonicalSessionId: 'main', createdAt: 1, updatedAt: 1 }).run();
  store.insert(schema.sessions).values({ id: 'main', title: 'main', source: 'bot', status: 'active', createdAt: 1, updatedAt: 1 }).run();
  store.insert(schema.botSessionLinks).values({ id: 'link-main', botId: 'bot', sessionId: 'main', role: 'canonical', createdAt: 1 }).run();
});
afterEach(() => { raw.close(); });

async function read(readPositions: Record<string, number> = {}, mainReadAt: number | null = 1) {
  const [profile] = store.select().from(schema.botProfiles).all();
  const client = createDbClientForHandle({ db: raw, drizzle: store });
  return readBotProfileProjection({ client, userDataDir: '/tmp', assertCurrent() {} }, profile!, 'main', mainReadAt, {
    isTurnRunning: id => running.has(id), readModelChain: async () => [],
    readTopicActivity: ids => readBotTopicActivity(store, ids, {
      readPositions: new Map(Object.entries(readPositions)), isTurnRunning: id => running.has(id), pendingItemIds: () => [], assertCurrent() {},
    }),
  });
}
const topicOf = (profile: Awaited<ReturnType<typeof read>>, id: string) => profile.sessions.find(session => session.id === id);

describe('topic unread projection', () => {
  it('counts a never-opened topic in full and keeps it apart from the private chat', async () => {
    addTopic('t1');
    say('main', 30, 'main reply');
    say('t1', 40, 'first'); say('t1', 41, 'question', null, 'user'); say('t1', 42, 'second');
    const profile = await read();
    expect(topicOf(profile, 't1')).toMatchObject({ unreadCount: 2, lastMessagePreview: 'second', lastMessageAt: 42 });
    expect(profile).toMatchObject({ unreadCount: 1, lastMessagePreview: 'main reply', lastMessageAt: 30 });
    expect(topicOf(profile, 'main')).not.toHaveProperty('unreadCount');
  });

  it('reading the private chat leaves topics alone and reading a topic leaves the private chat alone', async () => {
    addTopic('t1');
    say('main', 30, 'main reply'); say('t1', 40, 'first'); say('t1', 42, 'second');
    const mainRead = await read({}, 30);
    expect([mainRead.unreadCount, topicOf(mainRead, 't1')?.unreadCount]).toEqual([0, 2]);
    const topicRead = await read({ 'thread:t1': 40 }, 1);
    expect([topicRead.unreadCount, topicOf(topicRead, 't1')?.unreadCount]).toEqual([1, 1]);
    expect(topicOf(await read({ 'thread:t1': 42 }), 't1')).toMatchObject({ unreadCount: 0, lastMessagePreview: 'second' });
  });

  it('leaves out unfinished, failed, withheld, internal and rewound replies', async () => {
    addTopic('t1');
    say('t1', 40, 'done');
    say('t1', 41, 'failed attempt', { failedSamplingAttempt: true });
    say('t1', 42, 'pending attempt', { samplingAttemptPending: { runtimeId: 'r' } });
    say('t1', 43, 'progress', { assistantPhase: 'commentary' });
    say('t1', 44, 'resumed', { autoResume: true, turnCompleted: true });
    say('t1', 45, 'nested', { parentUuid: 'toolu_1', turnCompleted: true });
    say('t1', 46, '');
    say('t1', 47, 'rewound');
    raw.exec("UPDATE messages SET rewind_at = 48 WHERE created_at = 47");
    say('t1', 49, 'still writing', null);
    running.add('t1');
    expect(topicOf(await read(), 't1')).toMatchObject({ unreadCount: 1, lastMessagePreview: 'done', lastMessageAt: 40 });
    running.clear();
    expect(topicOf(await read(), 't1')).toMatchObject({ unreadCount: 2, lastMessagePreview: 'still writing' });
  });

  it('leaves out only a reply that ended in a recorded failure, and still shows its text', async () => {
    addTopic('t1');
    say('t1', 40, 'before the flag existed', null); say('t1', 41, 'old failure', { message: 'x' }, 'error');
    say('t1', 50, 'next', null, 'user'); say('t1', 51, 'stopped by hand', { turnCompleted: false });
    say('t1', 60, 'resume', { autoResume: true }, 'user'); say('t1', 61, 'handed over', { turnCompleted: false });
    say('t1', 62, 'continued', { turnCompleted: false }); say('t1', 63, 'failure', null, 'error');
    expect(topicOf(await read(), 't1')).toMatchObject({ unreadCount: 3, lastMessagePreview: 'continued', lastMessageAt: 62 });
    raw.exec('DELETE FROM messages WHERE created_at = 63');
    expect(topicOf(await read(), 't1')?.unreadCount).toBe(4);
  });

  it.each([
    ['archived topic', "UPDATE bot_session_links SET archived_at = 50 WHERE session_id = 't1'"],
    ['deleted topic', "UPDATE sessions SET status = 'deleted' WHERE id = 't1'"],
    ['withdrawn root message', "UPDATE messages SET rewind_at = 50 WHERE id = 'root-t1'"],
    ['cleared private chat', "UPDATE sessions SET cleared_at = 50 WHERE id = 'main'"],
  ])('does not count an %s', async (_name, change) => {
    addTopic('t1');
    say('t1', 40, 'reply');
    expect(topicOf(await read(), 't1')?.unreadCount).toBe(1);
    raw.exec(change);
    expect((await read()).sessions.reduce((sum, session) => sum + (session.unreadCount ?? 0), 0)).toBe(0);
  });

  it('caps at 100 and finds a visible reply behind a page of hidden ones', async () => {
    addTopic('busy'); addTopic('quiet');
    for (let index = 0; index < 130; index += 1) say('busy', 100 + index, `reply ${index}`);
    say('quiet', 50, 'buried');
    for (let index = 0; index < 120; index += 1) say('quiet', 100 + index, 'nested', { parentUuid: 'toolu_1', turnCompleted: true }, 'assistant', `n${index}`);
    const profile = await read();
    expect(topicOf(profile, 'busy')).toMatchObject({ unreadCount: 100, lastMessagePreview: 'reply 129' });
    expect(topicOf(profile, 'quiet')).toMatchObject({ unreadCount: 1, lastMessagePreview: 'buried', lastMessageAt: 50 });
  });

  const texts = [
    'Plain', '中文', 'かな', '한국어', '**粗体**', '# Title', '- item\n- item', '> quote', '`code`', '42', '1. ', '👍', '。', 'a\n', ' lead',
    '', ' ', '\n\n', '- \n', '**', '---', '<!-- hidden -->', '<br>', '![](picture.png)', '![alt](picture.png)', '看图 ![](picture.png)', '[](link)',
    '```js\n```', '```js\nrun();\n```', '~~~js\n~~~', '~~~js\nrun();\n~~~', '- ![](picture.png)', '1. ![](picture.png)', '(note)', '“引用”', 'ー', 'é', '&nbsp;', '[UI_ACTION_TRIGGER]run', '\u200b', '<|im_end|>',
  ];
  const parents = ['toolu_1', 'TOOLU-1', 'call_1', 'call-1', 'chatcmpl-tool-1', 'Bash_12', '0d9f3c1e-aaaa-4bbb-8ccc-1234567890ab', 'message-1',
    '\tcall-1', '\ntoolu-1', '\u00a0call_1', 'a1', '0d9f3c1e-aaaa-4bbb-8ccc-1234567890abc', ''];
  const isShown = (text: string, parentUuid?: string) =>
    !(parentUuid && isSubagentParentToolUseId(parentUuid)) && Boolean(extractMessagePreview(JSON.stringify(text), 'assistant'));

  it.each(texts)('counts %j exactly when it would be shown', async text => {
    addTopic('t1');
    say('t1', 40, 'shown'); say('t1', 41, text);
    expect(topicOf(await read(), 't1')?.unreadCount).toBe(isShown(text) ? 2 : 1);
  });

  it.each(parents)('treats a reply under parent %s the way the chat does', async parentUuid => {
    addTopic('t1');
    say('t1', 40, 'shown'); say('t1', 41, 'child', { parentUuid, turnCompleted: true });
    expect(topicOf(await read(), 't1')?.unreadCount).toBe(isShown('child', parentUuid) ? 2 : 1);
  });

  it('has nothing unread when the only reply after a question cannot be seen', async () => {
    addTopic('t1');
    say('t1', 40, 'question', null, 'user'); say('t1', 41, '~~~js\n~~~');
    expect(topicOf(await read(), 't1')).toMatchObject({ unreadCount: 0, lastMessagePreview: 'question' });
  });

  it.each([...texts.map(text => [text, undefined] as const), ...parents.map(parentUuid => ['child', parentUuid] as const)])(
    'leaves nothing unread once another device has read a topic holding %j under parent %j', async (text, parentUuid) => {
      addTopic('t1');
      say('t1', 40, 'question', null, 'user'); say('t1', 41, text, { parentUuid, turnCompleted: true });
      const readAt = await clampBotTopicReadAt(store, 't1', 9_999, 0, { running: false, pendingItemIds: [] });
      expect(topicOf(await read({ 'thread:t1': readAt }), 't1')?.unreadCount).toBe(0);
    });

  it('gives a mixed topic the number that judging its replies one by one gives', async () => {
    const replies = [...texts.map(text => ({ text, parentUuid: undefined as string | undefined })),
      ...parents.flatMap(parentUuid => ['child', '子任务', ''].map(text => ({ text, parentUuid })))];
    addTopic('mixed');
    replies.forEach(({ text, parentUuid }, index) => {
      say('mixed', 40 + index, text, { parentUuid, turnCompleted: true }, 'assistant', `mixed-${index}`);
      addTopic(`alone-${index}`);
      say(`alone-${index}`, 40, text, { parentUuid, turnCompleted: true });
    });
    const profile = await read();
    const shown = replies.map(({ text, parentUuid }) => Number(isShown(text, parentUuid)));
    expect(replies.map((_, index) => topicOf(profile, `alone-${index}`)?.unreadCount)).toEqual(shown);
    expect(topicOf(profile, 'mixed')?.unreadCount).toBe(shown.reduce((sum, value) => sum + value, 0));
  });

  it('counts plain replies without fetching their text', async () => {
    addTopic('t1');
    for (let index = 0; index < 60; index += 1) say('t1', 100 + index, `reply ${index}`);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(topicOf(await read({ 'thread:t1': 109 }), 't1')?.unreadCount).toBe(50);
      expect(parse.mock.calls.filter(([text]) => text.startsWith('"reply'))).toHaveLength(1);
    } finally { parse.mockRestore(); }
  });

  it('fetches only the replies it has to judge, and still caps the total at 100', async () => {
    addTopic('t1');
    for (let index = 0; index < 60; index += 1) say('t1', 100 + index, `reply ${index}`);
    for (let index = 0; index < 5; index += 1) say('t1', 90 + index, `**bold ${index}**`);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(topicOf(await read(), 't1')?.unreadCount).toBe(65);
      expect(parse.mock.calls.filter(([text]) => text.startsWith('"reply'))).toHaveLength(1);
    } finally { parse.mockRestore(); }
    for (let index = 0; index < 50; index += 1) say('t1', 200 + index, `**more ${index}**`);
    expect(topicOf(await read(), 't1')?.unreadCount).toBe(100);
  });

  it('uses the same number of queries for one topic and for a full batch', async () => {
    const prepare = vi.spyOn(raw, 'prepare');
    const count = async () => { prepare.mockClear(); await read(); return prepare.mock.calls.length; };
    addTopic('t0'); say('t0', 40, 'reply');
    const one = await count();
    expect(one).toBeGreaterThan(3);
    for (let index = 1; index < 99; index += 1) { addTopic(`t${index}`); say(`t${index}`, 40, 'reply'); }
    expect(await count()).toBe(one);
    const scan = prepare.mock.calls.map(([query]) => query).find(query => query.includes('json_each'))!;
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${scan}`).all(...Array.from({ length: (scan.match(/\?/g) ?? []).length }, () => 't0')) as { detail: string }[];
    expect(plan.map(step => step.detail).filter(detail => /SCAN (messages|picked)/.test(detail))).toEqual([]);
  });

  it('counts a reply that starts early and only settles after newer ones were read', async () => {
    addTopic('t1');
    say('t1', 40, 'older'); say('t1', 50, 'slow', { samplingAttemptPending: { runtimeId: 'r' } });
    expect(topicOf(await read({ 'thread:t1': 40 }), 't1')?.unreadCount).toBe(0);
    raw.exec(`UPDATE messages SET agent_meta = '{"turnCompleted":true}' WHERE created_at = 50`);
    expect(topicOf(await read({ 'thread:t1': 40 }), 't1')?.unreadCount).toBe(1);
  });

  it('collects only missing topic positions and preserves previews and newer replies', async () => {
    addTopic('historical'); addTopic('fresh');
    say('historical', 40, 'old first'); say('historical', 50, 'old second');
    say('fresh', 40, 'new reply');
    const missingReadPositions = {};
    const activity = await readBotTopicActivity(store, ['historical', 'fresh'], {
      readPositions: new Map([['thread:fresh', 1]]),
      isTurnRunning: id => running.has(id),
      pendingItemIds: () => [],
      assertCurrent() {},
      missingReadPositions,
    });
    expect(missingReadPositions).toEqual({ 'thread:historical': 50 });
    expect(activity.get('historical')).toEqual({ unreadCount: 0, lastMessagePreview: 'old second', lastMessageAt: 50 });
    expect(activity.get('fresh')).toEqual({
      unreadCount: 1, lastMessagePreview: 'new reply', lastMessageAt: 40,
      unreadMessageIds: ['fresh-40-new reply'], unreadMessageTimes: [40],
    });
  });

  it('seeds an old topic before a live pending reply so its later confirmation stays unread', async () => {
    addTopic('historical');
    say('historical', 40, 'old reply');
    say('historical', 50, 'pending reply', { agentMessageId: 'pending', samplingAttemptPending: { runtimeId: 'r' }, turnCompleted: true });
    say('historical', 60, 'visible reply');
    running.add('historical');
    const missingReadPositions: Record<string, number> = {};
    const pendingItemIds = ['pending'];
    const initial = await readBotTopicActivity(store, ['historical'], {
      readPositions: new Map(),
      isTurnRunning: id => running.has(id),
      pendingItemIds: id => id === 'historical' ? pendingItemIds : [],
      assertCurrent() {},
      missingReadPositions,
    });

    expect(missingReadPositions).toEqual({ 'thread:historical': 49 });
    expect(initial.get('historical')).toMatchObject({ unreadCount: 0, lastMessageAt: 60 });
    expect(await clampBotTopicReadAt(store, 'historical', 9_999, missingReadPositions['thread:historical']!, {
      running: true, pendingItemIds,
    })).toBe(49);

    raw.exec(`UPDATE messages SET agent_meta = '{"samplingAttemptPending":false,"turnCompleted":true}' WHERE created_at = 50`);
    running.delete('historical');
    const settled = await readBotTopicActivity(store, ['historical'], {
      readPositions: new Map(Object.entries(missingReadPositions)),
      isTurnRunning: id => running.has(id),
      pendingItemIds: () => [],
      assertCurrent() {},
    });
    expect(settled.get('historical')?.unreadCount).toBe(2);
  });

  it('seeds before an unfinished reply while the topic is running', async () => {
    addTopic('historical');
    say('historical', 40, 'old reply');
    say('historical', 50, 'unfinished reply', { agentMessageId: 'unfinished' });
    say('historical', 60, 'visible reply');
    running.add('historical');
    const missingReadPositions: Record<string, number> = {};
    await readBotTopicActivity(store, ['historical'], {
      readPositions: new Map(),
      isTurnRunning: id => running.has(id),
      pendingItemIds: () => [],
      assertCurrent() {},
      missingReadPositions,
    });
    expect(missingReadPositions).toEqual({ 'thread:historical': 49 });
  });

  it('ignores a stale pending marker when the message is absent from the live pending roster', async () => {
    addTopic('historical');
    say('historical', 40, 'old reply');
    say('historical', 50, 'stale pending reply', { agentMessageId: 'orphan', samplingAttemptPending: { runtimeId: 'old' } });
    say('historical', 60, 'visible reply');
    const missingReadPositions: Record<string, number> = {};
    await readBotTopicActivity(store, ['historical'], {
      readPositions: new Map(),
      isTurnRunning: () => false,
      pendingItemIds: () => [],
      assertCurrent() {},
      missingReadPositions,
    });
    expect(missingReadPositions).toEqual({ 'thread:historical': 60 });
  });

  it.each([['same millisecond', 50], ['written with an earlier time', 45]])(
    'cannot see a later write %s as the read position', async (_name, at) => {
      addTopic('t1');
      say('t1', 50, 'read');
      say('t1', at, 'late');
      expect(topicOf(await read({ 'thread:t1': 50 }), 't1')?.unreadCount).toBe(0);
    });
});

describe('topic read position from another device', () => {
  const slow = { agentMessageId: 'slow', samplingAttemptPending: { runtimeId: 'r' } };
  const clamp = (at: number, lastReadAt = 0, pendingItemIds = ['slow']) =>
    clampBotTopicReadAt(store, 't1', at, lastReadAt, { running: running.has('t1'), pendingItemIds });

  it('stops at the newest finished reply instead of the reported clock', async () => {
    addTopic('t1');
    say('t1', 40, 'done'); say('t1', 60, 'my follow-up', null, 'user');
    expect(await clamp(9_999)).toBe(40);
    expect(await clamp(39)).toBe(39);
    raw.exec("UPDATE sessions SET cleared_at = 41 WHERE id = 't1'");
    expect(await clamp(9_999)).toBe(0);
  });

  it('stops before an earlier reply that has not settled while the topic is running', async () => {
    addTopic('t1');
    say('t1', 40, 'done'); say('t1', 50, 'slow', slow); say('t1', 60, 'quick');
    running.add('t1');
    expect(await clamp(9_999)).toBe(49);
    expect(topicOf(await read({ 'thread:t1': 49 }), 't1')?.unreadCount).toBe(1);
    raw.exec(`UPDATE messages SET agent_meta = '{"turnCompleted":true}' WHERE created_at = 50`);
    expect(topicOf(await read({ 'thread:t1': 49 }), 't1')?.unreadCount).toBe(2);
    expect(await clamp(9_999)).toBe(60);
  });

  it.each([true, false])('never passes a written but unconfirmed reply, even one marked complete (running=%s)', async isRunning => {
    addTopic('t1');
    say('t1', 40, 'done'); say('t1', 50, 'slow', { ...slow, turnCompleted: true }); say('t1', 60, 'quick');
    if (isRunning) running.add('t1');
    expect(await clamp(9_999)).toBe(49);
    raw.exec("UPDATE sessions SET cleared_at = 55 WHERE id = 't1'");
    expect(await clamp(9_999)).toBe(60);
  });

  it.each([true, false])('is not held back by an unconfirmed reply nobody will settle (running=%s)', async isRunning => {
    addTopic('t1');
    say('t1', 50, 'orphan', { ...slow, agentMessageId: 'orphan', turnCompleted: true }); say('t1', 60, 'quick');
    if (isRunning) running.add('t1');
    expect(await clamp(9_999)).toBe(60);
    expect(await clamp(9_999, 0, [])).toBe(60);
  });

  it('is not held back by a confirmed reply whose late text put it on the list again', async () => {
    addTopic('t1');
    say('t1', 50, 'slow', { agentMessageId: 'slow', samplingAttemptPending: false, turnCompleted: true }); say('t1', 60, 'quick');
    expect(await clamp(9_999)).toBe(60);
  });
});

it('keeps companion positions when the window also reports more topics than the ordinary limit', () => {
  const topics = Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`thread:t${index}`, index + 1]));
  const positions = readLastReadAtMap({ lastReadAtByBotId: { ...topics, bot: 9 } });
  expect([positions.get('bot'), positions.get('thread:t0'), positions.get('thread:t2000')]).toEqual([9, 1, 2001]);
});

it('takes the further topic position from either side and still ignores group positions', () => {
  const merged = mergeBotReadPositions(new Map([['bot', 5], ['thread:a', 10], ['thread:b', 40]]),
    { bot: 9, 'thread:a': 30, 'thread:b': 20, 'thread:c': 7, 'group:g': 3 }, { bot: 6, 'thread:a': 30 });
  expect(Object.fromEntries(merged)).toEqual({ bot: 6, 'thread:a': 30, 'thread:b': 40, 'thread:c': 7 });
});

it('keeps distinct unread identities for simultaneous direct replies and topics', async () => {
  addTopic('t1');
  for (const id of ['main', 't1']) {
    say(id, 60, 'first');
    say(id, 60, 'second');
  }
  const result = await read();
  const wire = JSON.parse(JSON.stringify([result]));
  expect(checkHostIpcValue(findHostIpcEntry('local-db:bots:list:v2')!.result!, wire)).toBeNull();
  expect(checkHostIpcValue(findHostIpcEntry('local-db:bots:get:v2')!.result!, wire[0])).toBeNull();
  expect(result.unreadMessageTimes).toEqual([60, 60]);
  expect(topicOf(result, 't1')?.unreadMessageTimes).toEqual([60, 60]);
  expect(result.unreadMessageIds?.slice().sort()).toEqual(['main-60-first', 'main-60-second']);
  expect(topicOf(result, 't1')?.unreadMessageIds?.slice().sort()).toEqual(['t1-60-first', 't1-60-second']);
});

it('keeps a restored topic cursor ahead of an automatic host seed but honors a real host acknowledgement', () => {
  const restored = mergeBotReadPositions(new Map([['thread:restored', 1000]]), { 'thread:restored': 2000 }, {});
  expect(restored.get('thread:restored')).toBe(1000);

  const acknowledged = mergeBotReadPositions(new Map([['thread:restored', 1000]]), { 'thread:restored': 2000 }, { 'thread:restored': 2500 });
  expect(acknowledged.get('thread:restored')).toBe(2500);

  const missing = mergeBotReadPositions(new Map(), { 'thread:new': 2000 }, {});
  expect(missing.get('thread:new')).toBe(2000);
});
