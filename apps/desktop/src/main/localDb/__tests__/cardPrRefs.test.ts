import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import { tx as runTx } from '../worker/opHandlers/tx';
import { ghostCards, messages, migrationMeta, sessionPrRefs, sessions } from '../schema';
import type { DbClient } from '../client/DbClient';
import { DB_TRANSPORT_OUTCOME_UNKNOWN } from '../client/DbTransport';
import { extractCardPrRefs } from '../../git-context/prRefExtractor';
import { writeMessageContentRow } from '../messageMutations';
import { reconcileUpdatedToolResultCards } from '../messagePrRefs';
import { writeMessageRow } from '../messageWrite';
import { invalidateShownCards } from '../../git-context/shownCards';
import {
  listPrRefs,
  managePrRefs,
  recomputePrRefsForSession,
  recordPrRefsForCards,
  recordPrRefsForImportedMessages,
  recordPrRefsForMessage,
  setPrRefsChangedListener,
  trackCardPrRefs,
} from '../../git-context/prRefsStore';

const h = vi.hoisted(() => ({ client: null as unknown, changed: vi.fn() }));
vi.mock('../client/current', () => ({
  getDbClient: () => h.client,
  getCurrentDbClientSnapshot: () => null,
  getCurrentDbClientUserId: () => 'test',
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));

let onQuery: ((sql: string) => void) | null = null;
const reads = { queries: [] as Array<{ sql: string; params: unknown[] }>, bodiesScanned: 0, largestScan: 0 };
let scanned = 0;
const sqlite = new Database(':memory:');
const db = drizzle(sqlite, {
  logger: {
    logQuery: (sql, params) => {
      reads.largestScan = Math.max(reads.largestScan, scanned);
      scanned = 0;
      reads.queries.push({ sql, params });
      onQuery?.(sql);
    },
  },
});
sqlite.function('like', { deterministic: true }, (pattern, value) => {
  if (pattern === '%xdt_card_id%') {
    scanned += 1;
    reads.bodiesScanned += 1;
  }
  const source = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('%', '[^]*').replaceAll('_', '[^]');
  return new RegExp(`^${source}$`, 'i').test(String(value)) ? 1 : 0;
});
for (const table of [sessions, messages, sessionPrRefs, migrationMeta, ghostCards] as SQLiteTable[]) {
  const config = getTableConfig(table);
  sqlite.exec(
    `CREATE TABLE "${config.name}" (${config.columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`,
  );
}
sqlite.exec('CREATE UNIQUE INDEX pr_identity ON session_pr_refs(session_id,provider,host,owner,repo,pr_number)');
sqlite.exec('CREATE UNIQUE INDEX message_identity ON messages(session_id,client_id)');
sqlite.exec('CREATE INDEX message_order ON messages(session_id,created_at)');

const CALL = '6f1c2f0e-1f4b-4a55-9d1e-2b7a3c4d5e6f';
const MR = 'https://git.example.com/group/sub/project/-/merge_requests/7';
const cardHtml = (slot: string, body = '') =>
  `<div data-ghost-width="full"><div data-ghost-pr-status="${slot}">CI</div>${body}</div>`;

function putCard(callId: string, html: string, sessionId: string | null = 's') {
  const card = { callId, ghostId: 'cindy-github', sessionId, html, height: 120, v: 1, updatedAt: 1 };
  db.insert(ghostCards).values(card).onConflictDoUpdate({ target: ghostCards.callId, set: { html } }).run();
  return card;
}

async function putToolResult(id: string, callId: string, createdAt: number, key = 'xdt_card_id') {
  const body = { clientId: id, role: 'tool_result' as const, content: { ok: true, [key]: callId }, createdAt };
  const { row } = await writeMessageRow(client(), 's', body);
  await recordPrRefsForMessage(row);
}

function putHistory(count: number, from: number) {
  const insert = sqlite.prepare("INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,'s','tool_result',?,?)");
  sqlite.transaction(() => {
    for (let i = 0; i < count; i += 1) insert.run(`h${from + i}`, `h${from + i}`, JSON.stringify({ ok: true, output: 'x'.repeat(64) }), from + i);
  })();
}

function resetReads() {
  scanned = 0;
  Object.assign(reads, { queries: [], bodiesScanned: 0, largestScan: 0 });
}

function messageReadPlans(): string[] {
  return reads.queries.filter(query => /^select .* from "messages"/.test(query.sql)).flatMap(query =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>).map(row => row.detail));
}

function expectOnlyKeyedMessageReads() {
  expect(reads.bodiesScanned).toBe(0);
  const plans = messageReadPlans();
  expect(plans.length).toBeGreaterThan(0);
  for (const detail of plans) expect(detail).toMatch(/\((?:id=\?|session_id=\? AND client_id=\?)\)/);
}

async function updateCard(callId: string, html: string) {
  const card = putCard(callId, html);
  h.changed.mockClear();
  resetReads();
  trackCardPrRefs(card);
}

const client = () => h.client as DbClient;
const prNumbers = async () => (await listPrRefs('s')).map((ref) => ref.prNumber);

beforeEach(() => {
  h.client = { drizzle: db, tx: async (name: string, args: unknown) => runTx(sqlite, { name, args }) };
  sqlite.exec('DELETE FROM sessions; DELETE FROM messages; DELETE FROM session_pr_refs; DELETE FROM migration_meta; DELETE FROM ghost_cards;');
  db.insert(sessions).values({ id: 's', title: 'fixture', workingDir: '/fixture', source: 'desktop', createdAt: 1, updatedAt: 1 }).run();
  h.changed.mockClear();
  setPrRefsChangedListener(h.changed);
});
afterAll(() => sqlite.close());

describe('extractCardPrRefs', () => {
  it('reads only the declared GitHub or GitLab PR, not links in the card body', () => {
    expect(extractCardPrRefs(cardHtml('Example/Repo#12', '<a href="https://github.com/other/repo/pull/99">x</a>')))
      .toEqual([{ owner: 'example', repo: 'repo', prNumber: 12, url: 'https://github.com/example/repo/pull/12' }]);
    expect(extractCardPrRefs(cardHtml(MR))).toMatchObject([
      { provider: 'gitlab', host: 'git.example.com', owner: 'group/sub', repo: 'project', prNumber: 7 },
    ]);
    expect(extractCardPrRefs(cardHtml('not-a-pr'))).toEqual([]);
    expect(extractCardPrRefs('<div>https://github.com/example/repo/pull/3</div>')).toEqual([]);
  });

  it('reads the open-only, merge-ready and archive markers of cards that are not followed', () => {
    const viewed = '<div data-ghost-width="full"><span data-ghost-pr-open-only="example/repo#13">open</span>'
      + '<button data-ghost-pr-merge-ready="example/repo#13">merge</button></div>';
    expect(extractCardPrRefs(viewed)).toMatchObject([{ prNumber: 13 }]);
    const merged = `<div><button data-ghost-task-archive="${MR}" data-ghost-task-archive-auto="">archive</button></div>`;
    expect(extractCardPrRefs(merged)).toMatchObject([{ provider: 'gitlab', prNumber: 7 }]);
    expect(extractCardPrRefs('<div data-ghost-pr-settings="PR 设置"></div>')).toEqual([]);
  });

  it('reads markers only from element attributes, not from text that spells them out', () => {
    expect(extractCardPrRefs('<div><code> data-ghost-pr-status="example/repo#14"</code></div>')).toEqual([]);
    expect(extractCardPrRefs('<p>see data-ghost-pr-open-only="example/repo#14"</p><div data-ghost-pr-status="example/repo#15"></div>'))
      .toMatchObject([{ prNumber: 15 }]);
    expect(extractCardPrRefs('<style>.x::before{content:\'<div data-ghost-pr-status="example/repo#18">\'}</style><div></div>'))
      .toEqual([]);
  });
});

describe('plugin card PR associations', () => {
  it('registers once the card is visible through its tool result, in either order', async () => {
    putCard(CALL, cardHtml('example/repo#5'));
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([]);
    expect(h.changed).not.toHaveBeenCalled();

    await putToolResult('result', CALL, 20);
    expect(await listPrRefs('s')).toMatchObject([
      { prNumber: 5, associationSource: 'explicit', associationOrigin: 'card', manuallyAdded: false, lastSeenAt: 20 },
    ]);
    expect(h.changed).toHaveBeenCalledTimes(1);

    await recordPrRefsForCards('s');
    expect(h.changed).toHaveBeenCalledTimes(1);

    const ask = '0d6b1c9a-7e2f-4c3b-8a1d-5e6f7a8b9c0d';
    putCard(ask, '<div>publish?</div>');
    await putToolResult('ask-result', ask, 30);
    putCard(ask, `<div><span data-ghost-pr-open-only="${MR}">open</span></div>`);
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([7, 5]);
    expect(h.changed).toHaveBeenCalledTimes(2);
  });

  it('places a new card association before manually reordered links without moving existing cards', async () => {
    const add = (prNumber: number) => managePrRefs('s', { action: 'add', url: `https://github.com/example/repo/pull/${prNumber}` }, async () => {});
    await add(1);
    await add(2);
    const refs = await listPrRefs('s');
    await managePrRefs('s', { action: 'reorder', ids: [refs.find(ref => ref.prNumber === 1)!.id, refs.find(ref => ref.prNumber === 2)!.id] }, async () => {});
    putCard(CALL, cardHtml('example/repo#3'));
    await putToolResult('result', CALL, 30);
    expect(await listPrRefs('s')).toMatchObject([
      { prNumber: 3, priority: 3, associationOrigin: 'card', manuallyAdded: false },
      { prNumber: 1, priority: 2 },
      { prNumber: 2, priority: 1 },
    ]);
    await add(4);
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([4, 3, 1, 2]);
    await recomputePrRefsForSession('s');
    expect(await prNumbers()).toEqual([4, 3, 1, 2]);
  });

  it('follows spawned cards, ignores media anchors, and drops the PR when the card is rewound or cleared', async () => {
    putCard(`${CALL}::sp1`, cardHtml('example/repo#6'));
    await putToolResult('poll', CALL, 10, 'xdt_anchor_card_id');
    expect(await prNumbers()).toEqual([]);
    await putToolResult('first', CALL, 20);
    expect(await prNumbers()).toEqual([6]);

    await putToolResult('later-poll', CALL, 40, 'xdt_anchor_card_id');
    db.update(messages).set({ rewindAt: 50 }).where(eq(messages.clientId, 'first')).run();
    await recomputePrRefsForSession('s');
    expect(await prNumbers()).toEqual([]);

    db.update(messages).set({ rewindAt: null }).run();
    await recomputePrRefsForSession('s');
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 6, lastSeenAt: 20 }]);
    db.update(sessions).set({ clearedAt: 30 }).where(eq(sessions.id, 's')).run();
    await recomputePrRefsForSession('s');
    expect(await prNumbers()).toEqual([]);
  });

  it('keeps a user removal and orders card and message mentions by time', async () => {
    putCard(CALL, cardHtml('example/repo#8'));
    await putToolResult('result', CALL, 30);
    const [ref] = await listPrRefs('s');
    await managePrRefs('s', { action: 'remove', id: ref.id }, async () => {});
    await recomputePrRefsForSession('s');
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([]);

    const url = 'https://github.com/example/repo/pull/9';
    db.insert(messages).values(
      { id: 'early', clientId: 'early', sessionId: 's', role: 'assistant', content: JSON.stringify(url), createdAt: 10 },
    ).run();
    await recordPrRefsForMessage({ id: 'early', sessionId: 's', role: 'assistant', content: url, createdAt: 10 });
    const other = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    putCard(other, cardHtml('example/repo#9'));
    await putToolResult('later', other, 40);
    await recomputePrRefsForSession('s');
    expect(await listPrRefs('s')).toMatchObject([
      { prNumber: 9, firstSeenAt: 10, lastSeenAt: 40, associationOrigin: 'message' },
    ]);
  });

  it('registers an exit-hook card drawn after its assistant message was saved', async () => {
    const turn = { id: 'turn', sessionId: 's', role: 'assistant' as const, content: 'done', createdAt: 20 };
    db.insert(messages).values({ ...turn, clientId: 'turn' }).run();
    await recordPrRefsForMessage(turn);
    trackCardPrRefs(putCard('turn', cardHtml('example/repo#12')));
    await vi.waitFor(async () => expect(await prNumbers()).toEqual([12]));
  });

  it('ignores superseded cards and card ids outside tool results', async () => {
    putCard(CALL, `<div data-cindy-superseded-by="newer-card" hidden></div>${cardHtml('example/repo#16')}`);
    await putToolResult('result', CALL, 20);
    expect(await prNumbers()).toEqual([]);

    const other = '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
    putCard(other, cardHtml('example/repo#17'));
    const pasted = { id: 'pasted', sessionId: 's', role: 'user' as const, content: JSON.stringify({ ok: true, xdt_card_id: other }), createdAt: 30 };
    db.insert(messages).values({ ...pasted, clientId: 'pasted' }).run();
    await recordPrRefsForMessage(pasted);
    await recomputePrRefsForSession('s');
    expect(await prNumbers()).toEqual([]);
  });

  it('invalidates plugin reviews after a saved tool result gains its card without creating a native binding', async () => {
    putCard(CALL, '<a data-ghost-task-pr="12:open" data-ghost-link="https://reviews.example/12">Review</a>');
    await putToolResult('result', 'no-card-yet', 20, 'xdt_image_url');
    expect(h.changed).not.toHaveBeenCalled();
    const row = await writeMessageContentRow(client(), 's', 'result', { ok: true, xdt_card_id: CALL });
    await reconcileUpdatedToolResultCards(row!);
    expect(h.changed).toHaveBeenCalledExactlyOnceWith('s', client(), true);
    expect(await prNumbers()).toEqual([]);
    h.changed.mockClear();
    db.update(messages).set({ rewindAt: 30 }).where(eq(messages.sessionId, 's')).run();
    await recomputePrRefsForSession('s');
    expect(h.changed).toHaveBeenCalledExactlyOnceWith('s', client(), true);
    h.changed.mockClear();
    await recordPrRefsForCards('s');
    expect(h.changed).not.toHaveBeenCalled();
    await putToolResult('second', CALL, 40);
    expect(h.changed).toHaveBeenCalledExactlyOnceWith('s', client(), true);
  });

  it('registers when the card id only arrives in a later update of the tool result', async () => {
    putCard(CALL, cardHtml('example/repo#19'));
    await putToolResult('result', 'no-card-yet', 20, 'xdt_image_url');
    expect(await prNumbers()).toEqual([]);
    const row = await writeMessageContentRow(client(), 's', 'result', { ok: true, xdt_card_id: CALL });
    await reconcileUpdatedToolResultCards(row!);
    expect(await prNumbers()).toEqual([19]);
  });

  it('ignores cards of other tasks and cards without a task', async () => {
    db.insert(sessions).values({ id: 'other', title: 'fixture', workingDir: '/fixture', source: 'desktop', createdAt: 1, updatedAt: 1 }).run();
    putCard(CALL, cardHtml('example/repo#10'), 'other');
    putCard('1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', cardHtml('example/repo#11'), null);
    await putToolResult('result', CALL, 20);
    await putToolResult('orphan', '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', 30);
    expect(await prNumbers()).toEqual([]);
    expect(h.changed).not.toHaveBeenCalled();
  });

  it('does not read the bodies of the whole task when a card that is already shown updates', async () => {
    putHistory(600, 100);
    putCard(CALL, cardHtml('example/repo#20'));
    await putToolResult('result', CALL, 1000);
    putHistory(600, 1100);
    for (const prNumber of [21, 22, 23]) {
      await updateCard(CALL, cardHtml(`example/repo#${prNumber}`, 'refreshed'));
      await vi.waitFor(async () => expect(await prNumbers()).toContain(prNumber));
      expectOnlyKeyedMessageReads();
    }
    expect((await listPrRefs('s')).map(ref => ref.lastSeenAt)).toEqual([1000, 1000, 1000, 1000]);
  });

  it('looks through a long task once, in bounded steps, when a card first updates after a restart', async () => {
    putHistory(700, 100);
    const old = '3d4e5f6a-7b8c-4d9e-8f1a-2b3c4d5e6f70';
    for (const [id, callId, createdAt] of [['old', old, 850], ['result', CALL, 900]] as const) {
      const content = JSON.stringify({ ok: true, xdt_card_id: callId });
      db.insert(messages).values({ id, clientId: id, sessionId: 's', role: 'tool_result', content, createdAt }).run();
    }
    putHistory(700, 1000);
    putCard(old, cardHtml('example/repo#30'));
    putCard(CALL, cardHtml('example/repo#31'));

    resetReads();
    await recordPrRefsForCards('s');
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 31, lastSeenAt: 900 }, { prNumber: 30, lastSeenAt: 850 }]);
    expect(reads.bodiesScanned).toBe(1402);
    expect(reads.largestScan).toBeLessThanOrEqual(500);

    resetReads();
    await recordPrRefsForCards('s');
    await recordPrRefsForCards('s');
    await putToolResult('again', old, 2000);
    expect(reads.bodiesScanned).toBe(0);
    expect(await listPrRefs('s')).toMatchObject([
      { prNumber: 30, firstSeenAt: 850, lastSeenAt: 2000 }, { prNumber: 31, lastSeenAt: 900 },
    ]);
  });

  it('keeps reading by key when a cleared task shows the same card several times', async () => {
    putCard(CALL, cardHtml('example/repo#35'));
    for (const at of [1000, 1010, 1020]) await putToolResult(`shown-${at}`, CALL, at);
    putHistory(300, 1100);
    db.update(sessions).set({ clearedAt: 1005 }).where(eq(sessions.id, 's')).run();
    await recomputePrRefsForSession('s');
    resetReads();
    await recordPrRefsForCards('s');
    expectOnlyKeyedMessageReads();
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 35, lastSeenAt: 1020 }]);
  });

  it('keeps card results that share a timestamp across a step boundary or arrive while the task is being read', async () => {
    const late = '4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7a8b';
    putHistory(499, 100);
    for (const id of ['same-1', 'same-2', 'same-3']) {
      const content = JSON.stringify(id === 'same-3' ? { ok: true, xdt_card_id: CALL } : { ok: true });
      db.insert(messages).values({ id, clientId: id, sessionId: 's', role: 'tool_result', content, createdAt: 599 }).run();
    }
    putHistory(600, 1000);
    putCard(CALL, cardHtml('example/repo#36'));
    putCard(late, cardHtml('example/repo#37'));
    let pages = 0;
    let arrival: Promise<void> | undefined;
    onQuery = sql => {
      if (!/^select "client_id", "content" from "messages"/.test(sql) || (pages += 1) !== 2) return;
      onQuery = null;
      arrival = putToolResult('late', late, 50);
    };
    try {
      await recordPrRefsForCards('s');
    } finally {
      onQuery = null;
    }
    expect(arrival).toBeDefined();
    await arrival;
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 36, lastSeenAt: 599 }, { prNumber: 37, lastSeenAt: 50 }]);
  });

  it('checks remembered messages against the task as it is now', async () => {
    putCard(CALL, cardHtml('example/repo#40'));
    await putToolResult('first', CALL, 20);
    await putToolResult('second', CALL, 40);
    const update = async (prNumber: number) => {
      putCard(CALL, cardHtml(`example/repo#${prNumber}`));
      await recordPrRefsForCards('s');
      return (await listPrRefs('s')).find(ref => ref.prNumber === prNumber)?.lastSeenAt;
    };
    expect(await update(41)).toBe(40);
    db.update(messages).set({ rewindAt: 50 }).where(eq(messages.clientId, 'second')).run();
    expect(await update(42)).toBe(20);
    db.update(messages).set({ content: '{"ok":true}' }).where(eq(messages.clientId, 'first')).run();
    expect(await update(43)).toBeUndefined();
    db.update(messages).set({ rewindAt: null }).run();
    expect(await update(44)).toBe(40);
    db.update(sessions).set({ clearedAt: 45 }).where(eq(sessions.id, 's')).run();
    expect(await update(45)).toBeUndefined();
  });

  it('finds card results that a bulk write added without announcing each message', async () => {
    putCard(CALL, cardHtml('example/repo#50'));
    await putToolResult('first', CALL, 20);
    for (const [reconcile, at] of [[recordPrRefsForImportedMessages, 60], [recomputePrRefsForSession, 80]] as const) {
      db.insert(messages).values({
        id: `bulk-${at}`, clientId: `bulk-${at}`, sessionId: 's', role: 'tool_result',
        content: JSON.stringify({ ok: true, xdt_card_id: CALL }), createdAt: at,
      }).run();
      await reconcile('s');
      expect(await listPrRefs('s')).toMatchObject([{ prNumber: 50, lastSeenAt: at }]);
      await recordPrRefsForCards('s');
      expect(await listPrRefs('s')).toMatchObject([{ prNumber: 50, lastSeenAt: at }]);
    }
  });

  it('keeps two cards that update in reverse order sorted by when they were shown in a manually ordered task', async () => {
    const [first, early, late] = ['1a', '2b', '3c'].map(head => `${head}${CALL.slice(2)}`) as [string, string, string];
    putCard(first, cardHtml('example/repo#60'));
    await putToolResult('first', first, 10);
    const [ref] = await listPrRefs('s');
    await managePrRefs('s', { action: 'reorder', ids: [ref!.id] }, async () => {});
    await putToolResult('early', early, 20);
    await putToolResult('late', late, 30);

    const cards = [putCard(late, cardHtml('example/repo#62')), putCard(early, cardHtml('example/repo#61'))];
    resetReads();
    for (const card of cards) trackCardPrRefs(card);
    await vi.waitFor(async () => expect(await prNumbers()).toHaveLength(3));
    expect(await prNumbers()).toEqual([62, 61, 60]);
    expect(reads.bodiesScanned).toBe(0);
  });

  it('reads a long run of messages with one timestamp in bounded steps', async () => {
    sqlite.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1300)
      INSERT INTO messages (id,client_id,session_id,role,content,created_at)
      SELECT 'same-' || i, 'same-' || i, 's', 'tool_result', CASE i WHEN 1300 THEN ? ELSE '{"ok":true}' END, 100 FROM n`)
      .run(JSON.stringify({ ok: true, xdt_card_id: CALL }));
    putCard(CALL, cardHtml('example/repo#63'));
    resetReads();
    await recordPrRefsForCards('s');
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 63, lastSeenAt: 100 }]);
    expect(reads.bodiesScanned).toBe(1300);
    expect(reads.largestScan).toBeLessThanOrEqual(500);
    const resumed = messageReadPlans().filter(detail => detail.includes('created_at=?'));
    expect(resumed).toHaveLength(2);
    for (const detail of resumed) expect(detail).toMatch(/COVERING INDEX \S+ \(session_id=\? AND created_at=\? AND rowid>\?\)/);
  });

  const LATE = `5e${CALL.slice(2)}`;
  const writeLate = (mode: 'insert' | 'rewrite') => mode === 'insert'
    ? writeMessageRow(client(), 's', { clientId: 'late', role: 'tool_result', content: { ok: true, xdt_card_id: LATE }, createdAt: 20 })
    : writeMessageContentRow(client(), 's', 'late', { ok: true, xdt_card_id: LATE });

  it.each(['insert', 'rewrite'] as const)('finds a card whose %s was saved although the write reported a failure', async mode => {
    putCard(CALL, cardHtml('example/repo#80'));
    await putToolResult('first', CALL, 10);
    if (mode === 'rewrite') await putToolResult('late', 'summary', 20, 'note');
    const busy = Object.assign(new Error('database busy'), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
    client().tx = (async (name: string, args: unknown) => {
      const saved = runTx(sqlite, { name, args });
      onQuery = sql => { if (/from "messages"/.test(sql)) throw busy; };
      if (mode === 'insert') throw busy;
      return saved;
    }) as DbClient['tx'];
    try {
      await expect(writeLate(mode)).rejects.toThrow();
    } finally {
      onQuery = null;
    }
    expect(db.select().from(messages).where(eq(messages.clientId, 'late')).get()?.content).toContain(LATE);
    trackCardPrRefs(putCard(LATE, cardHtml('example/repo#81')));
    await vi.waitFor(async () => expect(await prNumbers()).toEqual([81, 80]));
  });

  it.each([
    ['insert', 'known before the write'], ['rewrite', 'known before the write'],
    ['insert', 'read while the write waits'], ['rewrite', 'read while the write waits'],
  ] as const)('keeps the shown order when a newer card updates before the %s is confirmed (task %s)', async (mode, warmed) => {
    const newer = `6f${CALL.slice(2)}`;
    putCard(CALL, cardHtml('example/repo#82'));
    await putToolResult('first', CALL, 10);
    const [ref] = await listPrRefs('s');
    await managePrRefs('s', { action: 'reorder', ids: [ref!.id] }, async () => {});
    if (mode === 'rewrite') await putToolResult('late', 'summary', 20, 'note');
    await putToolResult('newer', newer, 30);
    if (warmed === 'read while the write waits') invalidateShownCards(client());

    const [started, confirmed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const saved = Promise.withResolvers<void>();
    client().tx = (async (name: string, args: unknown) => {
      await started.promise;
      const result = runTx(sqlite, { name, args });
      saved.resolve();
      await confirmed.promise;
      return result;
    }) as DbClient['tx'];
    const write = writeLate(mode);
    if (warmed === 'read while the write waits') await recordPrRefsForCards('s');
    started.resolve();
    await saved.promise;
    putCard(LATE, cardHtml('example/repo#83'));
    putCard(newer, cardHtml('example/repo#84'));
    resetReads();
    await recordPrRefsForCards('s');
    expect(reads.bodiesScanned).toBe(0);
    confirmed.resolve();
    await write;
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([84, 83, 82]);
  });

  it('starts over when another writer had the task while it was being read', async () => {
    putHistory(1200, 1000);
    putCard(CALL, cardHtml('example/repo#64'));
    let pages = 0;
    onQuery = sql => {
      if (!/^select "client_id", "content" from "messages"/.test(sql) || (pages += 1) !== 2) return;
      onQuery = null;
      const content = JSON.stringify({ ok: true, xdt_card_id: CALL });
      db.insert(messages).values({ id: 'outside', clientId: 'outside', sessionId: 's', role: 'tool_result', content, createdAt: 50 }).run();
      invalidateShownCards(client());
    };
    try {
      await recordPrRefsForCards('s');
    } finally {
      onQuery = null;
    }
    expect(pages).toBe(2);
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 64, lastSeenAt: 50 }]);
  });

  it('reads a task with too many shown cards again instead of trusting a cut-off list', async () => {
    db.insert(sessions).values({ id: 'other', title: 'fixture', workingDir: '/fixture', source: 'desktop', createdAt: 1, updatedAt: 1 }).run();
    const kept = `4d${CALL.slice(2)}`;
    putCard(kept, cardHtml('example/repo#70'), 'other');
    db.insert(messages).values({
      id: 'kept', clientId: 'kept', sessionId: 'other', role: 'tool_result', content: JSON.stringify({ xdt_card_id: kept }), createdAt: 5,
    }).run();
    await recordPrRefsForCards('other');

    sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
      INSERT INTO messages (id,client_id,session_id,role,content,created_at)
      SELECT 'many-' || i, 'many-' || i, 's', 'tool_result', '{"xdt_card_id":"card-' || (i % 7) || '"}', i FROM n`);
    putCard(CALL, cardHtml('example/repo#71'));
    await putToolResult('last', CALL, 30_000);
    expect(await listPrRefs('s')).toMatchObject([{ prNumber: 71, lastSeenAt: 30_000 }]);

    putCard('card-1', cardHtml('example/repo#72'));
    resetReads();
    await recordPrRefsForCards('s');
    expect(reads.bodiesScanned).toBe(20_001);
    expect((await listPrRefs('s')).find(ref => ref.prNumber === 72)).toMatchObject({ lastSeenAt: 20_000 });
    const lookups = reads.queries.filter(query => / in \(/.test(query.sql)).map(query => query.params.length);
    expect(Math.max(...lookups)).toBeLessThanOrEqual(502);

    resetReads();
    await recordPrRefsForCards('other');
    expect(reads.bodiesScanned).toBe(0);
  });
});
