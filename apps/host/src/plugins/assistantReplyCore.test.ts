import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { asc, eq } from 'drizzle-orm';
import { chromium } from 'playwright-core';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { getGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { ghostCards, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { GHOST_ASSISTANT_HOOK_TIMEOUT_MS } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostTaskRuntimePlugins } from '../agent/task-runtime-plugins.js';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostPluginRuntime } from './runtime.js';

type Verdict = Record<string, unknown>;
interface Asked { hookId: string; data: { sessionId: string; text: string; model?: string }; answer(verdict: Verdict): Promise<unknown> }
type LiveSession = { id: string; instanceId: string; generation: number; agentKind: string; sent: unknown[]; emit(event: Record<string, unknown>): void };

const HOLD = 'HOST_PROFILE_IN_USE_BY_DESKTOP: reply fixture';
const REWRITTEN = 'ghosts:assistant-message-rewritten';
const PENDING = 'ghosts:assistant-message-pending';
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silent; } };

function substitutePages(t: TestContext) {
  const asked: Asked[] = [];
  const state: { onAsk: ((item: Asked) => unknown) | null; pages: Array<() => Promise<unknown>>; gone: boolean } = { onAsk: null, pages: [], gone: false };
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {}, isConnected: () => true, async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {}, async close() {}, browser: () => browser,
          async newPage() {
            let binding: (source: unknown, kind: string, payload?: unknown) => Promise<unknown>;
            let url = '', closed = false;
            const frame = { url: () => url };
            const page = {
              on() {}, isClosed: () => closed || state.gone, mainFrame: () => frame, route() {}, async close() { closed = true; },
              async exposeBinding(_name: string, handler: typeof binding) { binding = handler; },
              async goto(next: string) { url = next; }, async addScriptTag() {},
              async evaluateHandle() {
                return { async evaluate(_deliver: unknown, envelope: { name?: string; hookId: string; data: Asked['data'] }) {
                  if (envelope.name !== 'will-assistant-message') return true;
                  const item: Asked = { hookId: envelope.hookId, data: envelope.data,
                    answer: verdict => binding({ page, frame }, 'send', { type: 'event-verdict', hookId: envelope.hookId, ...verdict }) };
                  asked.push(item);
                  await state.onAsk?.(item);
                  return true;
                } };
              },
            };
            state.pages.push(() => binding({ page, frame }, 'ping'));
            return page;
          },
        };
      },
    };
    return browser;
  });
  return Object.assign(state, { asked });
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const plugin = substitutePages(context);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-reply-hook-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: root, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(root, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: LOCAL_DATA_OWNER_ID, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, LOCAL_DATA_OWNER_ID);
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });

  const manager = createHostGhostManager({ userDataDir: root, ownerId: LOCAL_DATA_OWNER_ID });
  t.after(() => manager.disposeNotificationIndex());
  const archive = await writeTestCindyPackage(path.join(root, 'reply.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'reply-check', name: 'Reply check', kind: 'chip', version: '1.0.0', entry: 'main.js',
    launch: 'resident', subscribe: { hooks: ['will-assistant-message'] },
    tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
  }, { 'main.js': '' });
  const installed = await manager.install(archive, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const ghost = installed.ghost;

  const pushes: Array<{ channel: string; payload: Record<string, unknown>; ownerStamp: unknown }> = [];
  const writable = { check: () => {} };
  const maintenance = { closed: false, assertAccepting() {} };
  const disk = { full: false, refused: 0 };
  async function open() {
    const hub = createEventHub();
    const runtime = await createHostPluginRuntime({
      profileDir: root, ownerId: LOCAL_DATA_OWNER_ID, manager, log: silent, isProfileHeld: () => false, assertWritable: () => writable.check(),
      maintenance: maintenance as never,
      assets: { bridgeSource: '', executablePath: undefined, nodeWorker: '', libraryWorker: '', close: async () => {} },
      credentials: { read: () => null, write() {}, remove: () => true }, getLoginEmail: () => null, getSession: () => undefined,
      requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }), invalidateFileConfirmations() {},
      modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
      appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
      publish: (channel, payload, ownerStamp) => { pushes.push({ channel, payload: payload as Record<string, unknown>, ownerStamp }); },
    });
    t.after(() => runtime.close());
    const maker = createFakeMaker();
    const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => { hub.publish(event as never); } });
    const taskPlugins = createHostTaskRuntimePlugins({ getMaker: () => maker as never, pluginHost: runtime.taskPlugins,
      selection: { readSessionRuntimeProfiles: async () => new Map(), applyPluginRoute: async () => { throw new Error('unused'); },
        getPendingSwitchIntent: () => undefined } as never,
      publish: event => { hub.publish(event); }, log: silent });
    const queue = createInputQueue({
      hub, interactions: createInteractionBroker({ hub }), getOwner: getCurrentDbClientSnapshot, readOwnerStamp: getActiveDataOwnerPushStamp,
      getMaker: () => maker, getTaskRuntimePlugins: () => taskPlugins,
      readSession: async (id: string) => ({ id, status: 'active', agentKind: 'codex', model: 'stored-model', providerId: 'xd',
        workingDir: root, permissionMode: 'ask', planModeEnabled: false }),
      persistMessage: async (...args: Parameters<typeof store>) => {
        if (disk.full) { disk.refused += 1; throw new Error('disk full'); }
        return store(...args);
      },
      readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
    } as never);
    t.after(() => queue.dispose().catch((error: Error) => { if (!disk.refused || !/drain task persistence/.test(error.message)) throw error; }));
    const before = plugin.pages.length;
    await runtime.reconcile();
    await context.waitFor(async () => {
      assert.equal(plugin.pages.length, before + 1);
      await plugin.pages.at(-1)!();
    }, { timeout: 10_000 });
    return { runtime, maker, queue };
  }
  const host = await open();

  async function addTask(id: string, fields: Partial<typeof sessions.$inferInsert> = {}) {
    await client.drizzle.insert(sessions).values({ id, title: id, workingDir: '/work/' + id, agentKind: 'codex', source: 'desktop',
      status: 'active', createdAt: 1, updatedAt: 1, ...fields }).run();
  }
  await addTask('task');

  const replies = async (id = 'task') => (await client.drizzle.select().from(messages).where(eq(messages.sessionId, id))
    .orderBy(asc(messages.createdAt), asc(messages.id))).filter(row => row.role === 'assistant');
  const texts = async (id = 'task') => (await replies(id)).map(row => row.content);

  async function start(id: string, text: string, target = host) {
    const sent = (target.maker.getSession(id) as LiveSession | null)?.sent.length ?? 0;
    await target.queue.enqueue(id, { clientId: `${id}-${text}`, text });
    await context.waitFor(() => assert.equal((target.maker.getSession(id) as LiveSession | null)?.sent.length, sent + 1), { timeout: 10_000 });
    return target.maker.getSession(id) as unknown as LiveSession;
  }
  const idle = (id = 'task') => context.waitFor(() => assert.ok(!host.queue.projection(id).running), { timeout: 10_000 });
  const stamp = (session: LiveSession) => ({ source: session.agentKind, sessionTurnGeneration: session.generation, sessionInstanceId: session.instanceId });
  function finish(session: LiveSession, reply: string, data: Record<string, unknown> = {}) {
    session.emit({ type: 'text', data: { text: reply, isFinal: true }, ...stamp(session) });
    session.emit({ type: 'done', data: { result: reply, ...data }, ...stamp(session) });
  }
  async function turn(reply: string, id = 'task') {
    const saved = (await replies(id)).length;
    finish(await start(id, `ask ${reply}`), reply);
    await context.waitFor(async () => assert.equal((await replies(id)).length, saved + 1), { timeout: 10_000 });
    await idle(id);
  }
  const waitForAsk = (count: number) => context.waitFor(() => assert.equal(plugin.asked.length, count), { timeout: 10_000 });
  const marks = () => pushes.filter(push => push.channel === PENDING).map(push => push.payload.pending);
  const waitForMarks = (expected: boolean[]) => context.waitFor(() => assert.deepEqual(marks(), expected), { timeout: 10_000 });
  const rewrites = () => pushes.filter(push => push.channel === REWRITTEN).map(push => push.payload);

  return { client, plugin, ghost, host, open, pushes, writable, maintenance, disk, addTask, replies, texts, idle, start, stamp, finish, turn,
    waitForAsk, marks, waitForMarks, rewrites,
    // real-wait: the absence of a write or a question has no event to await.
    settle: () => delay(150) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

test('a checker plugin lets a good reply through and adds its reminder to the next one exactly once', async t => {
  const f = await fixture(t);
  const reminders = ['', '[reminder] the last check still has an open problem', ''];
  f.plugin.onAsk = item => {
    const extra = reminders.shift();
    return item.answer(extra ? { action: 'rewrite', text: `${item.data.text}\n\n---\n${extra}` } : { action: 'allow' });
  };
  await f.turn('First answer\n\nwith **markdown**.');
  await f.waitForMarks([true, false]);
  assert.deepEqual(await f.texts(), ['First answer\n\nwith **markdown**.']);
  await f.turn('Second answer.');
  await f.waitForMarks([true, false, true, false]);
  await f.turn('Third answer.');
  await f.waitForMarks([true, false, true, false, true, false]);

  const second = 'Second answer.\n\n---\n[reminder] the last check still has an open problem';
  assert.deepEqual(await f.texts(), ['First answer\n\nwith **markdown**.', second, 'Third answer.']);
  assert.deepEqual(f.plugin.asked.map(item => item.data), ['First answer\n\nwith **markdown**.', 'Second answer.', 'Third answer.']
    .map(text => ({ sessionId: 'task', text, model: 'stored-model' })));
  const row = (await f.replies())[1]!;
  assert.deepEqual(f.rewrites(), [{ sessionId: 'task', clientId: row.clientId, ghostId: installedGhostStoragePart(f.ghost),
    ghostName: 'Reply check', text: second }]);
  assert.ok(f.pushes.filter(push => [REWRITTEN, PENDING].includes(push.channel))
    .every(push => JSON.stringify(push.ownerStamp) === JSON.stringify(getActiveDataOwnerPushStamp())));
});

test('a plugin that thinks for a long time blocks neither the task nor the next reply', async t => {
  const f = await fixture(t);
  await f.turn('Slow one.');
  await f.waitForAsk(1);
  await f.turn('Quick one.');
  await f.waitForAsk(2);
  await f.plugin.asked[1]!.answer({ action: 'allow' });
  await f.waitForMarks([true, true, false]);
  assert.deepEqual(await f.texts(), ['Slow one.', 'Quick one.']);
  await f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Slow one, checked.' });
  await f.waitForMarks([true, true, false, false]);
  assert.deepEqual(await f.texts(), ['Slow one, checked.', 'Quick one.']);
});

for (const [name, answer] of [
  ['answers with empty text', item => item.answer({ action: 'rewrite', text: '   ' })],
  ['answers without text', item => item.answer({ action: 'rewrite', text: { nested: true } })],
  ['answers with the same text', item => item.answer({ action: 'rewrite', text: item.data.text })],
  ['tries to block a reply that is already shown', item => item.answer({ action: 'block', reason: 'no' })],
  ['answers with an empty card', item => item.answer({ action: 'render', html: '  ' })],
] as Array<[string, (item: Asked) => unknown]>) {
  test(`the reply stays as it was when the plugin ${name}`, async t => {
    const f = await fixture(t);
    f.plugin.onAsk = answer;
    await f.turn('Original.');
    await f.waitForMarks([true, false]);
    assert.deepEqual(await f.texts(), ['Original.']);
    assert.deepEqual(f.rewrites(), []);
    assert.equal(f.pushes.some(push => push.channel === 'ghosts:card-updated'), false);
    f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: 'Changed.' });
    await f.turn('Next.');
    await f.waitForMarks([true, false, true, false]);
    assert.deepEqual(await f.texts(), ['Original.', 'Changed.']);
  });
}

test('the reply stays as it was when the plugin cannot be reached, and the next reply is offered again', async t => {
  const f = await fixture(t);
  f.plugin.gone = true;
  await f.turn('Original.');
  await f.waitForMarks([true, false]);
  assert.deepEqual([f.plugin.asked.length, await f.texts(), f.rewrites()], [0, ['Original.'], []]);
  f.plugin.gone = false;
  f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: 'Changed.' });
  await f.turn('Next.');
  await f.waitForMarks([true, false, true, false]);
  assert.deepEqual(await f.texts(), ['Original.', 'Changed.']);
});

test('a plugin that never answers is given up on after the shared limit, and its late answer changes nothing', async t => {
  const f = await fixture(t);
  const session = await f.start('task', 'ask');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.finish(session, 'Original.');
  await f.waitForAsk(1);
  t.mock.timers.tick(GHOST_ASSISTANT_HOOK_TIMEOUT_MS - 1);
  for (let turns = 0; turns < 20; turns += 1) await new Promise(setImmediate);
  assert.deepEqual(f.marks(), [true]);
  t.mock.timers.tick(1);
  await f.waitForMarks([true, false]);
  t.mock.timers.reset();
  await f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Too late.' });
  await f.settle();
  assert.deepEqual([f.marks(), await f.texts(), f.rewrites()], [[true, false], ['Original.'], []]);
});

for (const [name, change] of [
  ['the profile is handed to the desktop', f => { f.host.runtime.pauseForDesktop(HOLD); }],
  ['the plugin is turned off', f => f.host.runtime.setEnabled(installedGhostStoragePart(f.ghost), false)],
  ['the plugin runtime closes', f => f.host.runtime.close()],
] as Array<[string, (f: Fixture) => unknown]>) {
  test(`a reply still being checked keeps its text when ${name}`, async t => {
    const f = await fixture(t);
    await f.turn('Original.');
    await f.waitForAsk(1);
    await change(f);
    await f.waitForMarks([true, false]);
    await f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Too late.' }).catch(() => {});
    await f.settle();
    assert.deepEqual([await f.texts(), f.rewrites()], [['Original.'], []]);
  });
}

test('an answer accepted just before the profile is handed over is not written, not even after the Host gets it back', async t => {
  const f = await fixture(t);
  await f.turn('Original.');
  await f.waitForAsk(1);
  const answered = f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Too late.' });
  f.host.runtime.pauseForDesktop(HOLD);
  await answered.catch(() => {});
  assert.equal(await f.host.runtime.resumeAfterDesktop(), true);
  await f.settle();
  assert.deepEqual([await f.texts(), f.rewrites()], [['Original.'], []]);
  assert.equal(f.plugin.asked.length, 1);
});

test('a rewrite that was about to be saved is not written when the profile went to the desktop and came back meanwhile', async t => {
  const f = await fixture(t);
  const tx = f.client.tx.bind(f.client);
  const resumed: boolean[] = [];
  t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
    if (args[0] === 'message.updateContent' && !resumed.length) {
      f.host.runtime.pauseForDesktop(HOLD);
      resumed.push(await f.host.runtime.resumeAfterDesktop());
    }
    return tx(...args);
  });
  f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: 'Too late.' });
  await f.turn('Original.');
  await f.waitForMarks([true, false]);
  assert.deepEqual([resumed, await f.texts(), f.rewrites()], [[true], ['Original.'], []]);
});

test('losing the right to write at the last moment leaves the reply untouched', async t => {
  const f = await fixture(t);
  const tx = f.client.tx.bind(f.client);
  let reached = 0;
  t.mock.method(f.client, 'tx', (...args: Parameters<typeof tx>) => {
    if (args[0] === 'message.updateContent') {
      reached += 1;
      f.writable.check = () => { throw new Error('write lease lost'); };
    }
    return tx(...args);
  });
  f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: 'Changed.' });
  await f.turn('Original.');
  await f.waitForMarks([true, false]);
  assert.equal(reached, 1);
  assert.deepEqual([await f.texts(), f.rewrites()], [['Original.'], []]);
});

for (const [name, lose] of [
  ['the right to write is lost', f => { f.writable.check = () => { throw new Error('write lease lost'); }; }],
  ['the profile went to the desktop and came back', async f => {
    f.host.runtime.pauseForDesktop(HOLD);
    assert.equal(await f.host.runtime.resumeAfterDesktop(), true);
  }],
] as Array<[string, (f: Fixture) => unknown]>) {
  test(`a card that was about to be saved is not written when ${name}`, async t => {
    const f = await fixture(t);
    const select = f.client.drizzle.select.bind(f.client.drizzle) as (fields?: object) => ReturnType<typeof f.client.drizzle.select>;
    let reached = 0;
    t.mock.method(f.client.drizzle, 'select', (fields?: Record<string, unknown>) => {
      if (reached || !fields || Object.keys(fields).join() !== 'id' || fields.id !== messages.id) return select(fields);
      reached += 1;
      return { from: (table: typeof messages) => ({ where: (condition: ReturnType<typeof eq>) => ({ async limit(count: number) {
        const rows = await select(fields).from(table).where(condition).limit(count);
        assert.equal(rows.length, 1);
        await lose(f);
        return rows;
      } }) }) };
    });
    f.plugin.onAsk = item => item.answer({ action: 'render', html: '<div>card</div>' });
    await f.turn('Original.');
    await f.waitForMarks([true, false]);
    assert.equal(reached, 1);
    assert.equal(await getGhostCard((await f.replies())[0]!.clientId), null);
    assert.equal(f.pushes.some(push => push.channel === 'ghosts:card-updated'), false);
  });
}

for (const [verdict, intercept] of [
  [{ action: 'rewrite', text: 'Changed.' }, (t, f, undo) => {
    const tx = f.client.tx.bind(f.client);
    t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
      if (args[0] === 'message.updateContent') await undo();
      return tx(...args);
    });
  }],
  [{ action: 'render', html: '<div>card</div>' }, (t, f, undo) => {
    const insert = f.client.drizzle.insert.bind(f.client.drizzle);
    t.mock.method(f.client.drizzle, 'insert', (table: typeof ghostCards) => {
      if (table === ghostCards) undo();
      return insert(table);
    });
  }],
] as Array<[Verdict, (t: TestContext, f: Fixture, undo: () => unknown) => void]>) {
  test(`a ${verdict.action} that is being saved at the moment the reply is undone changes nothing and tells nobody`, async t => {
    const f = await fixture(t);
    await f.turn('Original.');
    await f.waitForAsk(1);
    let undone = 0;
    intercept(t, f, () => { undone += 1; return f.client.drizzle.update(messages).set({ rewindAt: 5 }).where(eq(messages.role, 'assistant')).run(); });
    await f.plugin.asked[0]!.answer(verdict);
    await f.waitForMarks([true, false]);
    const [reply] = await f.replies();
    assert.deepEqual([undone, reply!.content, reply!.rewindAt, await getGhostCard(reply!.clientId)], [1, 'Original.', 5, null]);
    assert.deepEqual([f.rewrites(), f.pushes.some(push => push.channel === 'ghosts:card-updated')], [[], false]);
  });
}

test('an answer that arrives after an account change is dropped without telling the new account', async t => {
  const f = await fixture(t);
  await f.turn('Original.');
  await f.waitForAsk(1);
  commitVolatileAppSession('cloud', 'someone-else', true);
  await f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Changed.' }).catch(() => {});
  await f.settle();
  assert.deepEqual([await f.texts(), f.rewrites(), f.marks()], [['Original.'], [], [true]]);
});

for (const [name, left, remove] of [
  ['task that was deleted', [], f => f.client.drizzle.update(sessions).set({ status: 'deleted' }).where(eq(sessions.id, 'task')).run()],
  ['reply that was undone', ['Original.'], f => f.client.drizzle.update(messages).set({ rewindAt: 5 }).where(eq(messages.role, 'assistant')).run()],
] as Array<[string, string[], (f: Fixture) => unknown]>) {
  for (const verdict of [{ action: 'rewrite', text: 'Changed.' }, { action: 'render', html: '<div>card</div>' }]) {
    test(`a ${verdict.action} answer for a ${name} meanwhile is dropped`, async t => {
      const f = await fixture(t);
      await f.turn('Original.');
      const [reply] = await f.replies();
      await f.waitForAsk(1);
      await remove(f);
      await f.plugin.asked[0]!.answer(verdict);
      await f.waitForMarks([true, false]);
      assert.deepEqual([await f.texts(), f.rewrites(), await getGhostCard(reply!.clientId)], [left, [], null]);
      assert.equal(f.pushes.some(push => push.channel === 'ghosts:card-updated'), false);
    });
  }
}

test('one reply is offered once, even when its end is reported again or the Host restarts', async t => {
  const f = await fixture(t);
  f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: `${item.data.text}\n\n---\nchecked` });
  const session = await f.start('task', 'ask');
  f.finish(session, 'Answer.');
  session.emit({ type: 'done', data: { result: 'Answer.' }, ...f.stamp(session) });
  await f.waitForMarks([true, false]);
  session.emit({ type: 'done', data: { result: 'Answer.' }, ...f.stamp(session) });
  await f.settle();
  assert.deepEqual([f.plugin.asked.length, await f.texts()], [1, ['Answer.\n\n---\nchecked']]);

  await f.host.queue.dispose();
  await f.host.runtime.close();
  const restarted = await f.open();
  await f.settle();
  assert.deepEqual([f.plugin.asked.length, await f.texts()], [1, ['Answer.\n\n---\nchecked']]);
  f.finish(await f.start('task', 'again', restarted), 'New answer.');
  await f.waitForAsk(2);
  await f.waitForMarks([true, false, true, false]);
  assert.deepEqual(await f.texts(), ['Answer.\n\n---\nchecked', 'New answer.\n\n---\nchecked']);
});

test('a reply finished in the background after the turn is offered too, once', async t => {
  const f = await fixture(t);
  await f.turn('In the turn.');
  await f.waitForAsk(1);
  await f.plugin.asked[0]!.answer({ action: 'allow' });
  await f.waitForMarks([true, false]);
  const session = await f.start('task', 'ask again');
  const background = { ...f.stamp(session), turnScope: 'background' };
  session.emit({ type: 'text', data: { text: 'In the background.', isFinal: true }, ...background });
  session.emit({ type: 'done', data: { result: 'In the background.' }, ...background });
  await f.waitForAsk(2);
  await f.plugin.asked[1]!.answer({ action: 'rewrite', text: 'In the background, checked.' });
  await f.waitForMarks([true, false, true, false]);
  assert.deepEqual([f.plugin.asked[1]!.data, await f.texts()],
    [{ sessionId: 'task', text: 'In the background.', model: 'stored-model' }, ['In the turn.', 'In the background, checked.']]);
});

test('a reply that could not be saved is not shown to the plugin, and later replies are', async t => {
  const f = await fixture(t);
  const session = await f.start('task', 'ask');
  f.disk.full = true;
  f.finish(session, 'Not saved.');
  await t.waitFor(() => assert.ok(f.disk.refused > 0), { timeout: 10_000 });
  await f.idle();
  await f.settle();
  assert.deepEqual([f.plugin.asked.length, f.marks(), await f.texts()], [0, [], []]);
  f.disk.full = false;
  await f.addTask('other');
  await f.turn('Saved.', 'other');
  await f.waitForAsk(1);
  assert.deepEqual(f.plugin.asked[0]!.data, { sessionId: 'other', text: 'Saved.', model: 'stored-model' });
});

test('team tasks, stopped or failed replies and replies without text are never offered', async t => {
  const f = await fixture(t);
  await f.addTask('worker', { orcaRole: 'worker' });
  await f.turn('From a worker.', 'worker');
  for (const status of ['failed', 'cancelled', 'interrupted']) {
    f.finish(await f.start('task', status), `Partial ${status}.`, { status });
    await f.idle();
  }
  const toolsOnly = await f.start('task', 'tools only');
  toolsOnly.emit({ type: 'done', data: { result: '' }, ...f.stamp(toolsOnly) });
  await f.idle();
  await f.settle();
  assert.deepEqual([f.plugin.asked.length, f.marks()], [0, []]);
});

test('a card answer is saved under the reply and announced as a reply card, and the reply text stays', async t => {
  const f = await fixture(t);
  f.plugin.onAsk = item => item.answer({ action: 'render', html: '<div>translated</div>', height: 5000 });
  await f.turn('Original.');
  await f.waitForMarks([true, false]);
  const [reply] = await f.replies();
  const saved = await getGhostCard(reply!.clientId);
  assert.deepEqual([saved?.sessionId, saved?.ghostId, saved?.html.includes('translated'), saved?.height],
    ['task', installedGhostStoragePart(f.ghost), true, 900]);
  const [update] = f.pushes.filter(push => push.channel === 'ghosts:card-updated').map(push => push.payload);
  assert.deepEqual([update?.callId, update?.sessionId, update?.turnCard, update?.html], [reply!.clientId, 'task', true, saved?.html]);
  assert.deepEqual(await f.texts(), ['Original.']);
});

test('a check counts as running work for an update, and an answer that already arrived is still saved while the Host winds down', async t => {
  const f = await fixture(t);
  const quiet = f.host.runtime.maintenanceActivity().ghost!;
  await f.turn('Original.');
  await f.waitForAsk(1);
  assert.equal(f.host.runtime.maintenanceActivity().ghost, quiet + 1);
  f.writable.check = () => { f.maintenance.closed = true; };
  await f.plugin.asked[0]!.answer({ action: 'rewrite', text: 'Changed.' });
  await f.waitForMarks([true, false]);
  assert.deepEqual([f.maintenance.closed, await f.texts()], [true, ['Changed.']]);
  await t.waitFor(() => assert.equal(f.host.runtime.maintenanceActivity().ghost, quiet));
});

test('closing the plugin runtime waits for a rewrite that is already being saved', async t => {
  const f = await fixture(t);
  const tx = f.client.tx.bind(f.client);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let saving = 0;
  t.mock.method(f.client, 'tx', async (...args: Parameters<typeof tx>) => {
    const result = await tx(...args);
    if (args[0] === 'message.updateContent') { saving += 1; await held; saving -= 1; }
    return result;
  });
  f.plugin.onAsk = item => item.answer({ action: 'rewrite', text: 'Changed.' });
  await f.turn('Original.');
  await t.waitFor(() => assert.equal(saving, 1), { timeout: 10_000 });
  let closed = false;
  const closing = f.host.runtime.close().then(() => { closed = true; });
  await f.settle();
  assert.equal(closed, false);
  release();
  await closing;
  assert.equal(saving, 0);
  assert.deepEqual(await f.texts(), ['Changed.']);
});
