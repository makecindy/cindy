import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { DEVICE_INPUT_ORIGIN } from '../../../desktop/src/main/maker-ipc/mobileClientPromptNote.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';

const unitProfile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-plan-mode-'));
configureAppDataDir(path.join(unitProfile, 'app-data'));
const signInUnitOwner = () => configureHostOwner({ userDataDir: unitProfile, ownerId: 'plan-mode-unit' });
signInUnitOwner();
const sqlite = new Database(path.join(unitProfile, 'plan-mode.sqlite'));
sqlite.exec(`CREATE TABLE IF NOT EXISTS messages(client_id TEXT, session_id TEXT, PRIMARY KEY(session_id, client_id));
  CREATE TABLE IF NOT EXISTS agent_input_queue_snapshots(session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, provider_id TEXT);`);
const unitDatabase = { drizzle: drizzle(sqlite) };
setCurrentDbClient(unitDatabase, 'plan-mode-unit');

after(async () => {
  clearCurrentDbClient();
  sqlite.close();
  rmSync(unitProfile, { recursive: true, force: true });
});

function ensureUnitOwner() {
  if (!getActiveAppSession().dataOwnerId) signInUnitOwner();
  if (!getCurrentDbClientSnapshot()) setCurrentDbClient(unitDatabase, 'plan-mode-unit');
}

function createHarness(readSession) {
  ensureUnitOwner();
  const maker = createFakeMaker();
  const persisted = [];
  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession,
    persistMessage: async (sessionId, input) => {
      persisted.push({ sessionId, ...input });
    },
    readAuthorizationHistory: async id => persisted.filter(row => row.sessionId === id),
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish() {} },
  });
  return { maker, persisted, queue };
}

async function waitForSend(maker, sessionId, count) {
  const deadline = Date.now() + 5000;
  while ((maker.getSession(sessionId)?.sendOptions.length ?? 0) < count) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${count} sends on ${sessionId}`);
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return maker.getSession(sessionId);
}

for (const cold of [false, true]) {
  test(`Host enqueue honors explicit planMode: false override while stored planModeEnabled is true (${cold ? 'cold' : 'live'} runtime)`, async t => {
    t = lifoCleanup(t);
    const settings = {
      status: 'active',
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      providerId: 'xd',
      permissionMode: 'acceptEdits',
      planModeEnabled: true,
    };
    const h = createHarness(async id => ({ id, ...settings }));
    t.after(() => h.queue.dispose());
    const id = cold ? 'host-override-false-cold' : 'host-override-false-live';

    if (!cold) {
      await h.queue.enqueue(id, { clientId: 'warmup', text: 'warmup' }, undefined, {
        [DEVICE_INPUT_ORIGIN]: 'local',
      });
      const live = await waitForSend(h.maker, id, 1);
      assert.equal(live.sendOptions[0].planMode, true);
      live.emit({ type: 'done' });
    }

    const expectedSendIndex = cold ? 1 : 2;
    await h.queue.enqueue(
      id,
      {
        clientId: 'retry-normal',
        text: 'fixed normal message',
        createOpts: { planMode: false },
      },
      undefined,
      { [DEVICE_INPUT_ORIGIN]: 'local' },
    );
    const session = await waitForSend(h.maker, id, expectedSendIndex);
    assert.equal(session.sendOptions.at(-1).planMode, false);
    assert.equal(session.options.planMode, true);

    session.emit({ type: 'done' });
    await h.queue.enqueue(
      id,
      { clientId: 'next-composer', text: 'next message using persisted plan toggle' },
      undefined,
      { [DEVICE_INPUT_ORIGIN]: 'local' },
    );
    await waitForSend(h.maker, id, expectedSendIndex + 1);
    assert.equal(session.sendOptions.at(-1).planMode, true);
    assert.equal(session.options.planMode, true);
  });

  test(`Host enqueue honors explicit planMode: true override while stored planModeEnabled is false (${cold ? 'cold' : 'live'} runtime)`, async t => {
    t = lifoCleanup(t);
    const settings = {
      status: 'active',
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      providerId: 'xd',
      permissionMode: 'acceptEdits',
      planModeEnabled: false,
    };
    const h = createHarness(async id => ({ id, ...settings }));
    t.after(() => h.queue.dispose());
    const id = cold ? 'host-override-true-cold' : 'host-override-true-live';

    if (!cold) {
      await h.queue.enqueue(id, { clientId: 'warmup', text: 'warmup' }, undefined, {
        [DEVICE_INPUT_ORIGIN]: 'local',
      });
      const live = await waitForSend(h.maker, id, 1);
      assert.equal(live.sendOptions[0].planMode, false);
      live.emit({ type: 'done' });
    }

    const expectedSendIndex = cold ? 1 : 2;
    await h.queue.enqueue(
      id,
      {
        clientId: 'retry-plan',
        text: 'retried plan message',
        createOpts: { planMode: true },
      },
      undefined,
      { [DEVICE_INPUT_ORIGIN]: 'local' },
    );
    const session = await waitForSend(h.maker, id, expectedSendIndex);
    assert.equal(session.sendOptions.at(-1).planMode, true);
    assert.equal(session.options.planMode, false);

    session.emit({ type: 'done' });
    await h.queue.enqueue(
      id,
      { clientId: 'next-normal', text: 'subsequent normal message' },
      undefined,
      { [DEVICE_INPUT_ORIGIN]: 'local' },
    );
    await waitForSend(h.maker, id, expectedSendIndex + 1);
    assert.equal(session.sendOptions.at(-1).planMode, false);
    assert.equal(session.options.planMode, false);
  });
}

test('Host enqueue honors same-account device-link planMode overrides in both directions', async t => {
  t = lifoCleanup(t);
  const planBySession = new Map([
    ['remote-override-false', true],
    ['remote-override-true', false],
  ]);
  const h = createHarness(async id => ({
    id,
    status: 'active',
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: '/tmp',
    providerId: 'xd',
    permissionMode: 'acceptEdits',
    planModeEnabled: planBySession.get(id) ?? false,
  }));
  t.after(() => h.queue.dispose());

  for (const [id, override] of [
    ['remote-override-false', false],
    ['remote-override-true', true],
  ]) {
    await runDeviceLinkInvokeContext(
      {
        controllerDeviceId: 'owner-laptop',
        controllerPlatform: 'darwin',
        channel: 'maker:input:enqueue',
      },
      () =>
        h.queue.enqueue(
          id,
          {
            clientId: `remote-${override}`,
            text: `remote retry ${override}`,
            createOpts: { planMode: override },
          },
          undefined,
          {},
        ),
    );
    const session = await waitForSend(h.maker, id, 1);
    assert.equal(session.sendOptions[0].planMode, override);
    assert.equal(session.options.planMode, planBySession.get(id));
  }
});

test('Host enqueue ignores forged createOpts.planMode from a shared-task guest', async t => {
  t = lifoCleanup(t);
  const planBySession = new Map([
    ['shared-plan-on', true],
    ['shared-plan-off', false],
  ]);
  const h = createHarness(async id => ({
    id,
    status: 'active',
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: '/tmp',
    providerId: 'xd',
    permissionMode: 'ask',
    planModeEnabled: planBySession.get(id) ?? false,
  }));
  t.after(() => h.queue.dispose());

  for (const [id, storedPlan] of [
    ['shared-plan-on', true],
    ['shared-plan-off', false],
  ]) {
    await runDeviceLinkInvokeContext(
      {
        controllerDeviceId: 'guest-phone',
        controllerPlatform: 'ios',
        channel: 'maker:input:enqueue',
        sharedTask: {
          author: { sessionId: id },
          isCurrent: () => true,
          authorize: () => true,
        },
      },
      () =>
        h.queue.enqueue(
          id,
          {
            clientId: `guest-${id}`,
            text: 'guest input',
            createOpts: { planMode: !storedPlan },
          },
          undefined,
          {},
        ),
    );
    const session = await waitForSend(h.maker, id, 1);
    assert.equal(session.sendOptions[0].planMode, storedPlan);
  }
});

test('Host handoff continues to ignore incoming createOpts.planMode', async t => {
  t = lifoCleanup(t);
  const h = createHarness(async id => ({
    id,
    status: 'active',
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: '/tmp',
    providerId: 'xd',
    permissionMode: 'ask',
    planModeEnabled: true,
  }));
  t.after(() => h.queue.dispose());

  await h.queue.enqueue(
    'handoff-plan-ignore',
    {
      clientId: 'handoff-1',
      text: 'delegated work',
      createOpts: { planMode: true },
    },
    {
      validateTarget: async () => ({ ok: true }),
      taskActionDeliveryGuard: async () => {},
      inheritTargetPlanMode: false,
      origin: { kind: 'session', senderSessionId: 'source', displayText: 'delegated work' },
      autoReviewUserText: { kind: 'agent-request', request: { userText: null } },
    },
  );
  const session = await waitForSend(h.maker, 'handoff-plan-ignore', 1);
  assert.equal(session.sendOptions[0].planMode, false);
  assert.equal(session.sendOptions[0].preservePlanMode, undefined);
});

test('Host enqueue forwards preservePlanMode for trusted desktop and owner device-link retries but strips it for shared-task guests', async t => {
  t = lifoCleanup(t);
  const h = createHarness(async id => ({
    id,
    status: 'active',
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: '/tmp',
    providerId: 'xd',
    permissionMode: 'acceptEdits',
    planModeEnabled: true,
  }));
  t.after(() => h.queue.dispose());

  await h.queue.enqueue(
    'desktop-preserve-plan',
    {
      clientId: 'retry-plan-desktop',
      text: 'retried plan message',
      createOpts: { planMode: true, preservePlanMode: true },
    },
    undefined,
    { [DEVICE_INPUT_ORIGIN]: 'local' },
  );
  const desktopSession = await waitForSend(h.maker, 'desktop-preserve-plan', 1);
  assert.equal(desktopSession.sendOptions[0].planMode, true);
  assert.equal(desktopSession.sendOptions[0].preservePlanMode, true);

  await runDeviceLinkInvokeContext(
    {
      controllerDeviceId: 'owner-laptop',
      controllerPlatform: 'darwin',
      channel: 'maker:input:enqueue',
    },
    () =>
      h.queue.enqueue(
        'remote-preserve-plan',
        {
          clientId: 'retry-plan-remote',
          text: 'remote retried plan message',
          createOpts: { planMode: true, preservePlanMode: true },
        },
        undefined,
        {},
      ),
  );
  const remoteSession = await waitForSend(h.maker, 'remote-preserve-plan', 1);
  assert.equal(remoteSession.sendOptions[0].planMode, true);
  assert.equal(remoteSession.sendOptions[0].preservePlanMode, true);

  await runDeviceLinkInvokeContext(
    {
      controllerDeviceId: 'guest-phone',
      controllerPlatform: 'ios',
      channel: 'maker:input:enqueue',
      sharedTask: {
        author: { sessionId: 'guest-preserve-plan' },
        isCurrent: () => true,
        authorize: () => true,
      },
    },
    () =>
      h.queue.enqueue(
        'guest-preserve-plan',
        {
          clientId: 'guest-forged-preserve',
          text: 'guest input',
          createOpts: { planMode: true, preservePlanMode: true },
        },
        undefined,
        {},
      ),
  );
  const guestSession = await waitForSend(h.maker, 'guest-preserve-plan', 1);
  assert.equal(guestSession.sendOptions[0].planMode, true);
  assert.equal(guestSession.sendOptions[0].preservePlanMode, undefined);
});

test('Host enqueue ignores per-message planMode and preservePlanMode overrides for ACP sessions', async t => {
  t = lifoCleanup(t);
  const h = createHarness(async id => ({
    id,
    status: 'active',
    agentKind: 'acp',
    model: 'stored-model',
    workingDir: '/tmp',
    providerId: 'plugin-acp',
    permissionMode: 'ask',
    planModeEnabled: true,
  }));
  t.after(() => h.queue.dispose());

  await h.queue.enqueue(
    'acp-no-override',
    {
      clientId: 'acp-retry-1',
      text: 'retried normal acp message',
      createOpts: { planMode: false, preservePlanMode: true },
    },
    undefined,
    { [DEVICE_INPUT_ORIGIN]: 'local' },
  );
  const session = await waitForSend(h.maker, 'acp-no-override', 1);
  assert.equal(session.sendOptions[0].planMode, true);
  assert.equal(session.sendOptions[0].preservePlanMode, undefined);
});
