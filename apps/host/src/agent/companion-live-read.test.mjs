import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq, isNull } from 'drizzle-orm';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, sharedTaskGuestPeer } from '@cindy/device-link';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { companionHomes } from '../../../desktop/src/main/companion-cloud/homes.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { botProfiles, botSessionLinks, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { interactionRef } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostEventPersistence } from './event-persistence.ts';
import { createHostCompanionLiveRead } from './companion-live-read.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const ownerId = 'companion-live-owner';
const list = { version: COMPANION_LIVE_VERSION, kind: 'list' };
const reply = { version: COMPANION_LIVE_VERSION, kind: 'reply', companionId: 'ada' };
const history = { version: COMPANION_LIVE_VERSION, kind: 'history', companionId: 'ada', limit: 10 };
const question = { kind: 'ask_user_question', requestId: 'ask-1', questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }] };

async function fixture(t) {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-companion-live-')));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  cleanup.after(() => companionHomes.reset());
  const db = client.drizzle;
  await db.insert(sessions).values({ id: 'ada-main', source: 'bot', title: 'Ada', createdAt: 1, updatedAt: 1 }).run();
  await db.insert(botProfiles).values({ id: 'ada', displayName: 'Ada', description: 'Reviewer', canonicalSessionId: 'ada-main',
    createdAt: 1, updatedAt: 1 }).run();
  await db.insert(botSessionLinks).values({ id: 'ada-canonical', botId: 'ada', sessionId: 'ada-main', role: 'canonical', createdAt: 1 }).run();

  const owner = getCurrentDbClientSnapshot();
  const publish = () => {};
  const persistence = createHostEventPersistence({ getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => getCurrentDbClientSnapshot() === owner,
    persistMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish }),
    publish, onPersistenceError: error => { throw error; } });
  persistence.noteSessionAgentKind('ada-main', 'cc');
  const write = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish });
  await write('ada-main', { clientId: 'user-1', role: 'user', content: 'Please review the launch plan' });
  persistence.noteTurnStarted('ada-main');
  const queueReply = () => persistence.event({ id: 'ada-main', workDir: profile, remoteHostId: null },
    { type: 'text', data: { text: 'The launch plan is ready', isFinal: true, isFullText: true, agentMessageId: 'reply-1' } });

  const grants = new Map([['phone', 1]]);
  const pending = new Map([['ada-main', [{ request: question }]]]);
  const activities = new Map([['ada', { sessionId: 'ada-main', phase: 'needs-interaction', workingPhase: null,
    currentActionSummary: 'Waiting for an answer', startedAtMs: 5, lastActivityAtMs: 6 }]]);
  const state = { drains: 0, whileDraining: () => {}, afterDrain: () => {}, onSources: () => {}, accessChecks: 0, revokeAtCheck: 0 };
  const read = createHostCompanionLiveRead({
    async listSources() {
      const rows = await getCurrentDbClientSnapshot().client.drizzle.select().from(botProfiles).where(isNull(botProfiles.hiddenAt));
      state.onSources();
      return rows.map(row => ({ id: row.id, name: row.displayName, description: row.description, avatar: row.avatar,
        avatarColor: row.avatarColor, status: row.status, canonicalSessionId: row.canonicalSessionId ?? undefined,
        lastMessagePreview: null, lastMessageAt: null, lastMessageRole: null, lastReplyAt: 7, needsAttention: false,
        hiddenAt: row.hiddenAt, pinnedAt: row.pinnedAt, activityAt: row.updatedAt, currentVersion: row.currentVersion, updatedAt: row.updatedAt }));
    },
    async candidates(sources) {
      return new Map(sources.map(source => [source.id, activities.has(source.id) ? [activities.get(source.id)] : []]));
    },
    pending: sessionId => pending.get(sessionId) ?? [],
    async flushMessages() {
      state.drains += 1;
      if (state.drains === 1) {
        await new Promise(resolve => setImmediate(resolve));
        queueReply();
      }
      const drained = persistence.drain();
      state.whileDraining();
      await drained;
      state.afterDrain();
    },
    captureAccess(device) {
      const generation = grants.get(device);
      return () => {
        state.accessChecks += 1;
        if (state.accessChecks === state.revokeAtCheck) grants.delete(device);
        if (!generation || grants.get(device) !== generation) throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
      };
    },
  });
  const call = (request, context = { controllerDeviceId: 'phone', channel: COMPANION_LIVE_CHANNEL }) =>
    runDeviceLinkInvokeContext(context, () => read(request));
  const stored = async () => (await db.select({ role: messages.role, content: messages.content }).from(messages)
    .where(eq(messages.sessionId, 'ada-main'))).map(row => `${row.role}:${row.content}`);
  return { call, read, state, grants, stored, db };
}

test('same-account device reads the live companion view, the drained reply and history', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.stored(), ['user:Please review the launch plan']);
  const view = await f.call(list);
  const ref = interactionRef('ada-main', 'ask-1');
  assert.equal(view.version, COMPANION_LIVE_VERSION);
  assert.deepEqual(view.conversations, { ada: 'ada-main' });
  assert.deepEqual(view.sessions, { [ref]: 'ada-main' });
  assert.deepEqual(view.companions.map(item => [item.id, item.name, item.status, item.activity.summary, item.interactions]),
    [['ada', 'Ada', 'awaiting', 'Waiting for an answer', [{ ref, kind: 'question', title: 'Ship it?' }]]]);
  assert.equal(f.state.drains, 0);
  const latest = await f.call(reply);
  assert.equal(f.state.drains, 1);
  assert.deepEqual(latest.reply && [latest.reply.text, latest.reply.truncated], ['The launch plan is ready', false]);
  assert.deepEqual(await f.stored(), ['user:Please review the launch plan', 'assistant:The launch plan is ready']);
  const recent = await f.call(history);
  assert.equal(f.state.drains, 2);
  assert.deepEqual(recent.history.messages.map(item => `${item.role}:${item.text}`),
    ['user:Please review the launch plan', 'assistant:The launch plan is ready']);
  assert.equal(recent.history.more, false);
  await assert.rejects(f.call({ version: COMPANION_LIVE_VERSION, kind: 'reply', companionId: 'missing' }), { code: 'TARGET_UNAVAILABLE' });
  await assert.rejects(f.call({ version: 0, kind: 'list' }), { code: 'INVALID_PARAMS' });
  assert.equal(f.state.drains, 2);
});

test('callers without a same-account device link never trigger a drain', async t => {
  const f = await fixture(t);
  await assert.rejects(f.read(reply), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.call(reply, { controllerDeviceId: 'phone', channel: 'maker:remote-resources:list' }), { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.call(reply, { controllerDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'phone'), channel: COMPANION_LIVE_CHANNEL }),
    { code: 'PERMISSION_DENIED' });
  await assert.rejects(f.call(history, { controllerDeviceId: 'tablet', channel: COMPANION_LIVE_CHANNEL }), { code: 'PERMISSION_DENIED' });
  const release = beginAppSessionBoundary();
  try {
    await assert.rejects(f.call(reply), { code: 'PRECONDITION_FAILED' });
  } finally {
    release();
  }
  assert.equal(f.state.drains, 0);
  assert.deepEqual(await f.stored(), ['user:Please review the launch plan']);
});

for (const [name, lapse, code] of [
  ['device revocation', f => f.grants.delete('phone'), 'PERMISSION_DENIED'],
  ['device re-pairing', f => f.grants.set('phone', 2), 'PERMISSION_DENIED'],
  ['account switch', () => commitVolatileAppSession('cloud', 'companion-live-other', true), 'PRECONDITION_FAILED'],
]) {
  test(`${name} before the drain leaves the persist queue untouched`, async t => {
    const f = await fixture(t);
    f.state.onSources = () => lapse(f);
    await assert.rejects(f.call(reply), { code });
    assert.equal(f.state.drains, 0);
    assert.deepEqual(await f.stored(), ['user:Please review the launch plan']);
  });

  test(`${name} while the drain is pending delivers nothing`, async t => {
    const f = await fixture(t);
    f.state.whileDraining = () => lapse(f);
    await assert.rejects(f.call(history), { code });
    assert.equal(f.state.drains, 1);
    assert.deepEqual(await f.stored(), ['user:Please review the launch plan', 'assistant:The launch plan is ready']);
  });
}

test('authorization lapsing right before the drain stops it at the pre-drain check', async t => {
  const f = await fixture(t);
  f.state.revokeAtCheck = 3;
  await assert.rejects(f.call(reply), { code: 'PERMISSION_DENIED' });
  assert.equal(f.state.accessChecks, 3);
  assert.equal(f.state.drains, 0);
  assert.deepEqual(await f.stored(), ['user:Please review the launch plan']);
});

test('a companion moving to another device during the drain is not delivered from here', async t => {
  const f = await fixture(t);
  f.state.whileDraining = () => companionHomes.update({ enabled: true, selfDeviceId: 'here', humanActorId: null, demotedBotIds: [],
    actors: [{ id: 'actor-ada', externalId: 'ada', name: 'Ada', avatar: null, homeDeviceId: 'laptop' }] });
  await assert.rejects(f.call(reply), { code: 'TARGET_UNAVAILABLE' });
  assert.equal(f.state.drains, 1);
  await assert.rejects(f.call(history), { code: 'TARGET_UNAVAILABLE' });
  assert.deepEqual((await f.call(list)).companions, []);
  assert.equal(f.state.drains, 1);
});

test('revocation after the drain completes withholds the drained reply', async t => {
  const f = await fixture(t);
  f.state.afterDrain = () => f.grants.delete('phone');
  await assert.rejects(f.call(reply), { code: 'PERMISSION_DENIED' });
  assert.equal(f.state.drains, 1);
});
