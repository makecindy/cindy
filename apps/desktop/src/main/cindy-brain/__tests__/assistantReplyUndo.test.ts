import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { updateMessageContent } from '../../localDb/ipc/messages.js';
import { ghostCards, messages, sessions } from '../../localDb/schema.js';
import { openOwnerDatabase } from '../../localDb/startupCore.js';
import { getGhostCard } from '../cardStoreDb.js';
import {
  GHOST_ASSISTANT_PENDING_CHANNEL, GHOST_ASSISTANT_REWRITTEN_CHANNEL, GHOST_CARD_UPDATED_CHANNEL, runGhostAssistantReplyHook,
} from '../index.js';

const h = vi.hoisted(() => ({ send: vi.fn(), screen: vi.fn() }));

vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.send } }] },
}));
vi.mock('../runtimePluginHost.desktop.js', () => ({
  createDesktopRuntimePluginHost: () => ({
    isGhostEligibleSession: async () => ({ outcome: 'eligible' }),
    getGhostSubscriptionGateway: () => ({ screenAssistantMessage: h.screen }),
  }),
}));
vi.mock('../assistantReplyHook.js', async importOriginal => ({
  ...await importOriginal<typeof import('../assistantReplyHook.js')>(),
  hasEnabledAssistantReplyHook: () => true,
}));

const REWRITE = { action: 'rewrite', ghostId: 'checker', ghostName: 'Checker', text: 'Changed.' };
const CARD = { action: 'render', ghostId: 'checker', ghostName: 'Checker', html: '<div>card</div>' };
const VEC = { darwin: 'vec0.dylib', win32: 'vec0.dll' }[process.platform as string] ?? 'vec0.so';
let root: string;
let opened: Awaited<ReturnType<typeof openOwnerDatabase>>;
let client: ReturnType<typeof createDbClientForHandle>;

beforeEach(async () => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-reply-undo-'));
  opened = await openOwnerDatabase({ userDataDir: root, ownerId: 'owner', isPackaged: false, drizzleDir: path.resolve('drizzle'),
    sqliteVecExtPath: path.resolve('native/sqlite-vec', `${process.platform}-${process.arch}`, VEC) });
  client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'owner');
  await client.drizzle.insert(sessions).values({ id: 'task', title: 'Task', workingDir: '/work', agentKind: 'codex', source: 'desktop',
    status: 'active', createdAt: 1, updatedAt: 1 }).run();
});
afterEach(() => {
  vi.restoreAllMocks();
  clearCurrentDbClient(client);
  opened.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const saveReply = () => client.drizzle.insert(messages).values({ id: 'row', clientId: 'reply', sessionId: 'task', role: 'assistant',
  content: 'Original.', createdAt: 2 }).run();
const undoReply = () => client.drizzle.update(messages).set({ rewindAt: 5 }).where(eq(messages.clientId, 'reply')).run();
const sent = (channel: string) => h.send.mock.calls.filter(call => call[0] === channel).map(call => call[1]);
async function finishReply(answer: object) {
  h.screen.mockResolvedValue(answer);
  runGhostAssistantReplyHook('task', 'reply', 'Original.');
  await vi.waitFor(() => expect(sent(GHOST_ASSISTANT_PENDING_CHANNEL).map(mark => mark.pending)).toEqual([true, false]));
}
async function outcome() {
  const [row] = await client.drizzle.select().from(messages).where(eq(messages.clientId, 'reply'));
  return {
    text: row?.content, card: (await getGhostCard('reply'))?.html,
    notices: [...sent(GHOST_ASSISTANT_REWRITTEN_CHANNEL).map(notice => notice.text), ...sent(GHOST_CARD_UPDATED_CHANNEL).map(notice => notice.html)],
  };
}

it('leaves a reply alone when it is undone just as the rewrite is being saved', async () => {
  await saveReply();
  const tx = client.tx.bind(client);
  const undone = vi.spyOn(client, 'tx').mockImplementation((async (...args: Parameters<typeof tx>) => {
    if (args[0] === 'message.updateContent') await undoReply();
    return tx(...args);
  }) as typeof client.tx);
  await finishReply(REWRITE);
  expect(undone.mock.calls.filter(([name]) => name === 'message.updateContent')).toHaveLength(1);
  expect(await outcome()).toEqual({ text: 'Original.', card: undefined, notices: [] });
});

it('adds no card to a reply that is undone just as the card is being saved', async () => {
  await saveReply();
  const insert = client.drizzle.insert.bind(client.drizzle);
  const undone = vi.spyOn(client.drizzle, 'insert').mockImplementation(((table: typeof ghostCards) => {
    if (table === ghostCards) undoReply();
    return insert(table);
  }) as typeof client.drizzle.insert);
  await finishReply(CARD);
  expect(undone.mock.calls.filter(([table]) => table === ghostCards)).toHaveLength(1);
  expect(await outcome()).toEqual({ text: 'Original.', card: undefined, notices: [] });
});

it.each([
  { answer: REWRITE, expected: { text: 'Changed.', card: undefined, notices: ['Changed.'] } },
  { answer: CARD, expected: { text: 'Original.', card: CARD.html, notices: [CARD.html] } },
])('still applies a $answer.action to a reply that stays', async ({ answer, expected }) => {
  await saveReply();
  await finishReply(answer);
  expect(await outcome()).toEqual(expected);
});

it('keeps the card of a reply that is still on its way to the database', async () => {
  await finishReply(CARD);
  expect(await outcome()).toEqual({ text: undefined, card: CARD.html, notices: [CARD.html] });
});

it.each([true, false, null])('leaves a tool result with outcome %s alone when it is undone just as it is being saved', async toolResultIsError => {
  await client.drizzle.insert(messages).values({ id: 'result', clientId: 'result', sessionId: 'task', role: 'tool_result',
    toolUseId: 'call', content: 'Old', agentMeta: '{"model":"m"}', createdAt: 3 }).run();
  const mark = (rewindAt: number | null) => client.drizzle.update(messages).set({ rewindAt }).where(eq(messages.clientId, 'result')).run();
  const save = (content: string, unlessRewound: boolean | undefined, assertCommit?: () => void) => updateMessageContent('task', 'result', content,
    undefined, { isCurrent: () => true, role: 'tool_result', toolResultIsError, ...(assertCommit ? { assertCommit } : {}) }, unlessRewound);
  const saved = async () => {
    const [row] = await client.drizzle.select().from(messages).where(eq(messages.clientId, 'result'));
    return [row!.content, JSON.parse(row!.agentMeta!)];
  };
  const shown = ['Shown', toolResultIsError === null ? { model: 'm' } : { model: 'm', toolResultIsError }];
  expect(await save('Shown', true)).toMatchObject({ clientId: 'result', content: 'Shown' });
  expect(await saved()).toEqual(shown);
  await expect(save('Late', true, () => { void mark(5); })).rejects.toThrow('Message was undone');
  expect(await saved()).toEqual(shown);
  await mark(null);
  expect(await save('Late', undefined, () => { void mark(5); })).toBeNull();
  expect(await saved()).toEqual(shown);
});
