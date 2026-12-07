/**
 * Plugin cards declare their PR with `data-ghost-pr-status`; the task PR list must pick it up.
 * Existing store tests only scan message text, so a PR shown only in a card never reached the title bar.
 * Minimal failure: a card for owner/repo#5 plus its tool result, and no PR association afterwards.
 * Tier: db (real in-memory SQLite, no account, network or filesystem data).
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { eq } from 'drizzle-orm';
import { tx as runTx } from '../worker/opHandlers/tx';
import { ghostCards, messages, migrationMeta, sessionPrRefs, sessions } from '../schema';
import { extractCardPrRefs } from '../../git-context/prRefExtractor';
import { reconcileUpdatedToolResultCards } from '../messagePrRefs';
import {
  listPrRefs,
  managePrRefs,
  recomputePrRefsForSession,
  recordPrRefsForCards,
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

const sqlite = new Database(':memory:');
const db = drizzle(sqlite);
for (const table of [sessions, messages, sessionPrRefs, migrationMeta, ghostCards] as SQLiteTable[]) {
  const config = getTableConfig(table);
  sqlite.exec(
    `CREATE TABLE "${config.name}" (${config.columns.map((c) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`,
  );
}
sqlite.exec('CREATE UNIQUE INDEX pr_identity ON session_pr_refs(session_id,provider,host,owner,repo,pr_number)');
sqlite.exec('CREATE UNIQUE INDEX message_identity ON messages(session_id,client_id)');

const CALL = '6f1c2f0e-1f4b-4a55-9d1e-2b7a3c4d5e6f';
const MR = 'https://git.example.com/group/sub/project/-/merge_requests/7';
const cardHtml = (slot: string, body = '') =>
  `<div data-ghost-width="full"><div data-ghost-pr-status="${slot}">CI</div>${body}</div>`;

function putCard(callId: string, html: string, sessionId: string | null = 's') {
  db.insert(ghostCards).values({ callId, ghostId: 'cindy-github', sessionId, html, height: 120, v: 1, updatedAt: 1 })
    .onConflictDoUpdate({ target: ghostCards.callId, set: { html } }).run();
}

/** The tool result as persisted: content carries the card id, like the real ghost_call result. */
async function putToolResult(id: string, callId: string, createdAt: number, key = 'xdt_card_id') {
  const content = JSON.stringify({ ok: true, [key]: callId });
  db.insert(messages).values({ id, clientId: id, sessionId: 's', role: 'tool_result', content, createdAt }).run();
  await recordPrRefsForMessage({ id, sessionId: 's', role: 'tool_result', content, createdAt });
}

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

  // Desktop run: a viewed, not-followed GitHub card has no pr-status slot, only these markers.
  it('reads the open-only, merge-ready and archive markers of cards that are not followed', () => {
    const viewed = '<div data-ghost-width="full"><span data-ghost-pr-open-only="example/repo#13">open</span>'
      + '<button data-ghost-pr-merge-ready="example/repo#13">merge</button></div>';
    expect(extractCardPrRefs(viewed)).toMatchObject([{ prNumber: 13 }]);
    const merged = `<div><button data-ghost-task-archive="${MR}" data-ghost-task-archive-auto="">archive</button></div>`;
    expect(extractCardPrRefs(merged)).toMatchObject([{ provider: 'gitlab', prNumber: 7 }]);
    expect(extractCardPrRefs('<div data-ghost-pr-settings="PR 设置"></div>')).toEqual([]);
  });

  // Sanitized text keeps quotes, so marker-like text in the body must not count as a declaration.
  it('reads markers only from element attributes, not from text that spells them out', () => {
    expect(extractCardPrRefs('<div><code> data-ghost-pr-status="example/repo#14"</code></div>')).toEqual([]);
    expect(extractCardPrRefs('<p>see data-ghost-pr-open-only="example/repo#14"</p><div data-ghost-pr-status="example/repo#15"></div>'))
      .toMatchObject([{ prNumber: 15 }]);
    // <style> keeps its CSS verbatim, so a fake tag inside generated content is not an element either.
    expect(extractCardPrRefs('<style>.x::before{content:\'<div data-ghost-pr-status="example/repo#18">\'}</style><div></div>'))
      .toEqual([]);
  });
});

describe('plugin card PR associations', () => {
  it('registers once the card is visible through its tool result, in either order', async () => {
    putCard(CALL, cardHtml('example/repo#5'));
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([]); // the tool call has not finished yet
    expect(h.changed).not.toHaveBeenCalled();

    await putToolResult('result', CALL, 20);
    expect(await listPrRefs('s')).toMatchObject([
      { prNumber: 5, associationSource: 'explicit', associationOrigin: 'card', manuallyAdded: false, lastSeenAt: 20 },
    ]);
    expect(h.changed).toHaveBeenCalledTimes(1);

    // A later card update with the same PR (e.g. a follow-up refresh) changes nothing.
    await recordPrRefsForCards('s');
    expect(h.changed).toHaveBeenCalledTimes(1);

    // The ask card for an unpublished branch gains its PR on update after publishing,
    // as a not-followed card: only the open-only marker names the PR.
    const ask = '0d6b1c9a-7e2f-4c3b-8a1d-5e6f7a8b9c0d';
    putCard(ask, '<div>publish?</div>');
    await putToolResult('ask-result', ask, 30);
    putCard(ask, `<div><span data-ghost-pr-open-only="${MR}">open</span></div>`);
    await recordPrRefsForCards('s');
    expect(await prNumbers()).toEqual([7, 5]);
    expect(h.changed).toHaveBeenCalledTimes(2);
  });

  it('follows spawned cards, ignores media anchors, and drops the PR when the card is rewound or cleared', async () => {
    putCard(`${CALL}::sp1`, cardHtml('example/repo#6'));
    // A media anchor only hangs media under a card that is already shown; it never shows the card.
    await putToolResult('poll', CALL, 10, 'xdt_anchor_card_id');
    expect(await prNumbers()).toEqual([]);
    await putToolResult('first', CALL, 20);
    expect(await prNumbers()).toEqual([6]);

    await putToolResult('later-poll', CALL, 40, 'xdt_anchor_card_id');
    db.update(messages).set({ rewindAt: 50 }).where(eq(messages.id, 'first')).run();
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
    putCard('turn', cardHtml('example/repo#12'));
    trackCardPrRefs({ sessionId: 's', html: cardHtml('example/repo#12') });
    await vi.waitFor(async () => expect(await prNumbers()).toEqual([12]));
  });

  it('ignores superseded cards and card ids outside tool results', async () => {
    // A replaced card is hidden by the renderer even though its old PR marker stays in the html.
    putCard(CALL, `<div data-cindy-superseded-by="newer-card" hidden></div>${cardHtml('example/repo#16')}`);
    await putToolResult('result', CALL, 20);
    expect(await prNumbers()).toEqual([]);

    // The renderer reads card ids only from tool results; pasted tool output in a chat message shows no card.
    const other = '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
    putCard(other, cardHtml('example/repo#17'));
    const pasted = { id: 'pasted', sessionId: 's', role: 'user' as const, content: JSON.stringify({ ok: true, xdt_card_id: other }), createdAt: 30 };
    db.insert(messages).values({ ...pasted, clientId: 'pasted' }).run();
    await recordPrRefsForMessage(pasted);
    await recomputePrRefsForSession('s');
    expect(await prNumbers()).toEqual([]);
  });

  it('registers when the card id only arrives in a later update of the tool result', async () => {
    putCard(CALL, cardHtml('example/repo#19'));
    // A long result is first saved capped, without the card id, then replaced with the full payload.
    await putToolResult('result', 'no-card-yet', 20, 'xdt_image_url');
    expect(await prNumbers()).toEqual([]);
    const content = JSON.stringify({ ok: true, xdt_card_id: CALL });
    db.update(messages).set({ content }).where(eq(messages.id, 'result')).run();
    await reconcileUpdatedToolResultCards({ id: 'result', sessionId: 's', role: 'tool_result', content, createdAt: 20 });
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
});
