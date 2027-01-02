import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostService, HOST_PATHS_ALLOWED_WHILE_HELD } from './service.mjs';
import { createHostWriteAdmission } from './agent/profile-hold.ts';
import { createBotProfilesWebReads } from './ipc-bindings/bot-profiles.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.ts';
import { setBroadcastTapListener, tapWindowBroadcast } from '../../desktop/src/main/device-link/broadcast-tap.ts';
import { createModelGroupHandlers } from '../../desktop/src/main/model-groups/handlersCore.ts';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.ts';

const HELD = 'HOST_PROFILE_IN_USE_BY_DESKTOP: held for this test';

function stubbedService(held) {
  const calls = [];
  const stub = (name) => new Proxy(async (...args) => { calls.push(name); return {}; }, {
    get: (target, key) => (key === 'then' ? undefined : stub(`${name}.${String(key)}`)),
  });
  const deps = new Proxy({
    profileHold: () => held(),
    windowTerminal: { replyIdentity: [() => 'owner', () => '1'], invoke: stub('windowTerminal.invoke') },
  }, {
    get: (target, key) => (key in target ? target[key] : stub(String(key))),
  });
  return { invoke: createHostService(deps), calls };
}

const isHeldRefusal = error => error?.code === 'PRECONDITION_FAILED' && error.message === `[PRECONDITION_FAILED] ${HELD}`;

for (const role of ['assistant', 'user']) {
  for (const serialized of [false, true]) {
    test(`external ${role} message creation cannot mint invitation opening provenance (serialized=${serialized})`, async () => {
      const calls = [];
      const invoke = createHostService({
        createMessage: async (...args) => { calls.push(args); return { id: 'created' }; },
      });
      const botOpening = { botId: 'bot-1', invitationId: 'forged', text: 'Keep my history' };
      const message = { clientId: 'bot-opening:forged', role, content: 'Keep my history', agentKind: null,
        agentMeta: { botOpening, botStarterOptions: ['Start'], delivery: 'turn' } };
      const input = { ...message, agentMeta: serialized ? JSON.stringify(message.agentMeta) : message.agentMeta };
      const result = await invoke('/api/messages/create', { sessionId: 'canonical', message: input }, { caller: 'device:test' });
      assert.equal(result.status, 201);
      assert.deepEqual(calls, [['canonical', { ...message, agentMeta: { botStarterOptions: ['Start'], delivery: 'turn' } }]]);
      assert.deepEqual(message.agentMeta.botOpening, botOpening);
      assert.deepEqual(input.agentMeta, serialized ? JSON.stringify(message.agentMeta) : message.agentMeta);
    });
  }
}

test('review projections are restricted to native clients while the existing single-task card read stays compatible', async () => {
  const calls = [];
  const invoke = createHostService({ listPluginCards: async request => {
    calls.push(request);
    return typeof request === 'string' ? { cards: [] } : { taskPrs: [] };
  } });
  const route = '/api/ghosts/cards';
  const query = { taskPrSessionIds: ['one', 'two'] };
  const body = { sessionId: query };
  await assert.rejects(invoke(route, body, { caller: 'device:test' }), { code: 'PERMISSION_DENIED' });
  assert.deepEqual((await invoke(route, body, { caller: 'local-api:test', trustedNativeClient: true })).body, { taskPrs: [] });
  assert.deepEqual((await invoke(route, { sessionId: 'one' }, { caller: 'device:test' })).body, { cards: [] });
  assert.deepEqual(calls, [query, 'one']);
});

test('while held, reads, stops and answers to the running turn still reach their handlers', async () => {
  const { invoke, calls } = stubbedService(() => HELD);
  for (const [kind, paths] of Object.entries(HOST_PATHS_ALLOWED_WHILE_HELD)) {
    for (const path of paths) {
      const before = calls.length;
      const trustedOnly = kind === 'trustedRead' || kind === 'trustedStop';
      if (trustedOnly) {
        const denied = await invoke(path, {}, { caller: 'device:test' }).then(
          result => result.body?.error,
          error => error?.code,
        );
        assert.equal(denied, 'PERMISSION_DENIED', `${kind} ${path} rejects untrusted callers even while held`);
        assert.equal(calls.length, before);
      }
      const result = await invoke(
        path,
        { sessionId: 'task', callId: 'call', agentKind: 'claude-code', request: {}, requestId: 'request', confirmed: false },
        { caller: 'device:test', ...(trustedOnly ? { trustedNativeClient: true } : {}) },
      );
      assert.equal(result.status, 200, `${kind} ${path} is answered`);
      assert.ok(calls.length > before, `${kind} ${path} reaches its handler`);
    }
  }
});

test('while held, stopping the running turn, answering it and renewing the account are never refused', async () => {
  const { invoke, calls } = stubbedService(() => HELD);
  for (const path of ['/api/input/stop', '/api/interactions/respond', '/api/ghosts/confirm/resolve',
    '/api/ghosts/install-consent/resolve',
    '/api/auth/refresh']) {
    const before = calls.length;
    const result = await invoke(path, { sessionId: 'task', requestId: 'request', confirmed: false }, { caller: 'device:test' });
    assert.equal(result.status, 200, path);
    assert.ok(calls.length > before, `${path} reaches its handler`);
  }
});

test('while held, an install consent can be declined but not accepted; a plugin confirmation either way', async () => {
  const { invoke, calls } = stubbedService(() => HELD);
  const answer = (path, confirmed) => invoke(path, { requestId: 'request', confirmed }, { caller: 'device:test' });
  await assert.rejects(answer('/api/ghosts/install-consent/resolve', true), isHeldRefusal);
  assert.deepEqual(calls, [], 'the acceptance reached no handler');
  const resolved = [];
  const cancel = await invoke('/api/ghosts/install-consent/resolve', { requestId: 'request', cancel: true }, {
    caller: 'native:test',
    trustedNativeClient: true,
    resolveDocumentConfirmation(...args) { resolved.push(args); return true; },
  });
  assert.deepEqual(cancel, { status: 200, body: { handled: true } });
  assert.deepEqual(resolved, [['install', 'request', undefined, true]]);
  assert.equal((await answer('/api/ghosts/install-consent/resolve', false)).status, 200);
  assert.equal((await answer('/api/ghosts/confirm/resolve', true)).status, 200);
  assert.equal((await answer('/api/ghosts/confirm/resolve', false)).status, 200);
  assert.equal(calls.length, 3);
});

test('owner drain admits reads without opening desktop hold write exceptions', async () => {
  const { reason } = createHostWriteAdmission(() => null, () => true);
  const { invoke, calls } = stubbedService(reason);
  for (const path of ['/api/ghosts/set-enabled', '/api/auth/refresh', '/api/plugin-engines/refresh',
    '/api/notifications/clear-session-attention', '/api/notifications/mark-session-unread',
    '/api/notifications/list-manual-unread', '/api/input/enqueue']) {
    await assert.rejects(invoke(path), { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING' });
  }
  assert.deepEqual(calls, []);
  assert.equal((await invoke('/api/ghosts')).status, 200);
});

const REFUSED = {
  sends: ['/api/input/enqueue', '/api/input/steer', '/api/input/resume', '/api/input/retry-last-error'],
  'queue edits': ['/api/input/remove', '/api/input/update-text', '/api/input/update-content', '/api/input/move',
    '/api/input/set-hold',
    '/api/input/clear-session', '/api/input/clear-error', '/api/input/set-interaction-lock', '/api/input/set-edit-lock',
    '/api/input/set-expanded'],
  'tasks': ['/api/sessions/create', '/api/sessions/update', '/api/sessions/delete', '/api/sessions/discard',
    '/api/sessions/commit', '/api/sessions/auto-title', '/api/messages/create'],
  'task settings and models': ['/api/sessions/set-model', '/api/sessions/set-effort', '/api/sessions/set-fast-mode',
    '/api/sessions/set-thinking-enabled', '/api/sessions/set-permission-mode', '/api/sessions/set-plan-mode',
    '/api/sessions/switch-agent'],
  'settings and profile files': ['/api/settings/appearance/set', '/api/settings/appearance/reset', '/api/settings/layout/set',
    '/api/settings/layout/reset', '/api/settings/sidebar/set', '/api/settings/shortcuts/set', '/api/project-info/set',
    '/api/project-info/auto-icon', '/api/project-aliases/set', '/api/project-aliases/delete', '/api/right-sidebar-tabs/upsert',
    '/api/browser-backend/set-kind', '/api/task-tags/execute', '/api/model-groups/set', '/api/model-groups/commit',
    '/api/model-groups/bind-session', '/api/model-groups/unbind-session', '/api/model-groups/route-note',
    '/api/model-groups/settings-save'],
  'reads that write': ['/api/browser-backend/get-health'],
  'plugins and accounts': ['/api/ghosts/set-enabled', '/api/plugin-engines/set-remote-use', '/api/plugin-engines/set-prefs',
    '/api/agents/logout', '/api/model-visibility/claim', '/api/model-access/retry'],
  'a path added later': ['/api/some-later-write'],
};

test('while held, every other path is refused, typed, before its handler runs; open, they run', async () => {
  let held = HELD;
  const { invoke, calls } = stubbedService(() => held);
  for (const [category, paths] of Object.entries(REFUSED)) {
    for (const path of paths) {
      await assert.rejects(invoke(path, { sessionId: 'task' }), isHeldRefusal, `${category}: ${path}`);
    }
  }
  assert.deepEqual(calls, [], 'no handler ran');
  held = null;
  await invoke('/api/sessions/set-model', { sessionId: 'task' });
  assert.ok(calls.length > 0, 'the same path runs once the profile is released');
});

test('buddy reads return Host directory profiles for the browser without device-link capabilities', async () => {
  const seen = [];
  const owner = { dataOwnerId: 'owner-1', ownerGeneration: 2 };
  const botDirectory = {
    async list(body, ctx) { seen.push(['list', body, ctx.owner]); return [{ id: 'bot-1', name: 'Mochi', dmThreadsSupported: true }]; },
    async get(botId, ctx) { seen.push(['get', botId, ctx.owner]); return { id: botId, name: 'Mochi', dmThreadsSupported: true }; },
    async followScopes() { return []; },
  };
  const invoke = createHostService({ bots: createBotProfilesWebReads({ botDirectory, owner: () => owner }) });
  const query = { lastReadAtByBotId: { 'bot-1': 5 } };
  assert.deepEqual(await invoke('/api/bots/list', query), { status: 200, body: [{ id: 'bot-1', name: 'Mochi' }] });
  assert.deepEqual(await invoke('/api/bots/get', { botId: 'bot-1' }), { status: 200, body: { id: 'bot-1', name: 'Mochi' } });
  assert.deepEqual(seen, [['list', query, owner], ['get', 'bot-1', owner]]);
});

test('a Host local smart routing save emits one shared-setter notification per account', async (t) => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-model-groups-service-'));
  const pushes = [];
  let serviceAnnouncements = 0;
  setBroadcastTapListener((channel, payload, ownerStamp) => {
    pushes.push({ channel, payload, ownerStamp });
    return true;
  });
  t.after(() => {
    setBroadcastTapListener(null);
    configureHostOwner({ userDataDir, ownerId: null });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  const modelGroups = createModelGroupHandlers({
    runtime: () => ({}),
    isDeviceLink: () => false,
    deviceLinkOrigin: () => undefined,
    readSessionTarget: async () => null,
    readTaskAccount: () => undefined,
    routeNotePorts: {},
  });
  const invoke = createHostService({
    readOwnerStamp: () => getActiveDataOwnerPushStamp(),
    modelGroups,
    modelGroupsChanged: (ownerStamp) => {
      serviceAnnouncements += 1;
      tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, ownerStamp);
    },
  });
  const expected = [];
  for (const ownerId of ['owner-a', 'owner-b']) {
    configureHostOwner({ userDataDir, ownerId });
    const ownerStamp = getActiveDataOwnerPushStamp();
    expected.push({ channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, ownerStamp });
    const saved = await invoke('/api/model-groups/set', { config: { routes: [] } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.routes, []);
  }

  assert.deepEqual(pushes, expected);
  assert.equal(serviceAnnouncements, 0);
});

test('a remote smart routing save without the revision it was read at is refused before it writes', async () => {
  const calls = [];
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const invoke = createHostService({
    readOwnerStamp: () => owner,
    modelGroupsChanged: () => { assert.fail('remote saves notify in DeviceLink'); },
    modelGroups: { saveForSettings: async (...args) => { calls.push(args); return { revision: 'r2', config: { routes: [] } }; } },
  });
  for (const revision of [undefined, '', 7]) {
    const result = await invoke('/api/model-groups/settings-save', { update: { routes: [] }, revision });
    assert.equal(result.status, 400);
  }
  assert.deepEqual(calls, []);
  const saved = await invoke('/api/model-groups/settings-save', { update: { routes: [] }, revision: 'r1' });
  assert.equal(saved.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].expectedRevision, 'r1');
});

test('remote smart routing save rechecks profile hold, hold generation, owner stamp, and caller guard before commit', async () => {
  let held = null;
  let holdGeneration = 1;
  let ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let ownerReady = true;
  let callerAllowed = true;
  let commitAction = null;

  const invoke = createHostService({
    profileHold: () => held,
    profileHoldGeneration: () => holdGeneration,
    readOwnerStamp: () => ownerStamp,
    isOwnerReady: () => ownerReady,
    modelGroups: {
      saveForSettings: async (_update, options) => {
        commitAction?.();
        options.assertCurrent();
        return { revision: 'r2', config: { routes: [] } };
      },
    },
  });

  const runSave = () => invoke(
    '/api/model-groups/settings-save',
    { update: { routes: [] }, revision: 'r1' },
    {
      assertCurrent: () => {
        if (!callerAllowed) throw new Error('[OWNER_CHANGED] caller lost ownership');
      },
    },
  );

  commitAction = () => { held = HELD; };
  await assert.rejects(runSave(), isHeldRefusal);

  held = null;
  commitAction = () => { holdGeneration += 1; };
  await assert.rejects(runSave(), /\[PRECONDITION_FAILED\]/);

  commitAction = () => { ownerStamp = { dataOwnerId: 'owner-b', ownerGeneration: 1 }; };
  await assert.rejects(runSave(), /\[OWNER_CHANGED\]/);

  commitAction = () => { ownerStamp = { dataOwnerId: ownerStamp.dataOwnerId, ownerGeneration: ownerStamp.ownerGeneration + 1 }; };
  await assert.rejects(runSave(), /\[OWNER_CHANGED\]/);

  commitAction = () => { ownerReady = false; };
  await assert.rejects(runSave(), /\[OWNER_CHANGED\]/);

  ownerReady = true;
  commitAction = () => { callerAllowed = false; };
  await assert.rejects(runSave(), /\[OWNER_CHANGED\]/);

  callerAllowed = true;
  commitAction = null;
  const ok = await runSave();
  assert.equal(ok.status, 200);
});

test('/api/input/move forwards the move options so the queue can resolve a neighbour anchor', async () => {
  const calls = [];
  const invoke = createHostService({ input: { move: async (...args) => { calls.push(args); return { ok: true }; } } });
  const opts = { beforeClientId: 'b', expectedClearBoundaryMs: null };
  await invoke('/api/input/move', { sessionId: 'task', clientId: 'c', targetIndex: 1, opts });
  await invoke('/api/input/move', { sessionId: 'task', clientId: 'c', targetIndex: 1 });
  assert.deepEqual(calls, [['task', 'c', 1, opts], ['task', 'c', 1, undefined]]);
});

test('forwards the tail recovery guard on retry and clear-error', async () => {
  const calls = [];
  const invoke = createHostService({
    input: {
      retryLastError: async (...args) => { calls.push(['retry', ...args]); return {}; },
      clearError: async (...args) => { calls.push(['clear', ...args]); return {}; },
    },
  });
  await invoke('/api/input/retry-last-error', { sessionId: 's', expectedTailRecoveryId: 't' });
  await invoke('/api/input/retry-last-error', { sessionId: 's', ownerConfirmed: true, confirmedRecoveryClientId: 'c', expectedTailRecoveryId: 't' });
  await invoke('/api/input/retry-last-error', { sessionId: 's' });
  await invoke('/api/input/clear-error', { sessionId: 's', expectedTailRecoveryId: 't' });
  await invoke('/api/input/clear-error', { sessionId: 's' });
  assert.deepEqual(calls, [
    ['retry', 's', { expectedTailRecoveryId: 't' }],
    ['retry', 's', { ownerConfirmed: true, confirmedRecoveryClientId: 'c', expectedTailRecoveryId: 't' }],
    ['retry', 's', undefined],
    ['clear', 's', { expectedTailRecoveryId: 't' }],
    ['clear', 's'],
  ]);
});

test('install-consent deferAfterEngineTurns is admitted only for trusted document installs and still blocked while held or with forge flags', async () => {
  let held = null;
  const { invoke } = stubbedService(() => held);
  const resolved = [];
  const docContext = {
    caller: 'native:test',
    trustedNativeClient: true,
    resolveDocumentConfirmation(...args) { resolved.push(args); return true; },
  };
  const ok = await invoke(
    '/api/ghosts/install-consent/resolve',
    { requestId: 'req-1', confirmed: true, deferAfterEngineTurns: true },
    docContext,
  );
  assert.deepEqual(ok, { status: 200, body: { handled: true } });
  assert.deepEqual(resolved, [['install', 'req-1', true, false, true]]);

  for (const [pathname, body, ctx] of [
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-2', confirmed: false, deferAfterEngineTurns: true }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-3', cancel: true, deferAfterEngineTurns: false }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-4', confirmed: true, deferAfterEngineTurns: 'yes' }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-5', confirmed: true, deferAfterEngineTurns: true }, { caller: 'device:test' }],
    ['/api/ghosts/confirm/resolve', { requestId: 'req-6', confirmed: true, deferAfterEngineTurns: true }, docContext],
    ['/api/ghosts/confirm/resolve', { requestId: 'req-7', confirmed: true, deferAfterEngineTurns: false }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-8', confirmed: true, deferAfterEngineTurns: true, alwaysAllowForge: true }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-9', confirmed: true, deferAfterEngineTurns: true, grantForgeAlwaysAllow: true }, docContext],
    ['/api/ghosts/install-consent/resolve', { requestId: 'req-10', confirmed: true, deferAfterEngineTurns: true, permissionUpdates: [] }, docContext],
  ]) {
    const res = await invoke(pathname, body, ctx);
    assert.equal(res.status, 400, `${pathname} ${JSON.stringify(body)}`);
  }
  assert.equal(resolved.length, 1);

  held = HELD;
  await assert.rejects(
    invoke('/api/ghosts/install-consent/resolve', { requestId: 'req-11', confirmed: true, deferAfterEngineTurns: true }, docContext),
    isHeldRefusal,
  );
  assert.equal(resolved.length, 1);
});

test('/api/auth/accounts/switch tolerates null or non-object body without TypeError', async () => {
  const seen = [];
  const invoke = createHostService({
    authAccounts: {
      switchAccount: async (input) => {
        seen.push(input);
        throw Object.assign(new Error('invalid'), { code: 'INVALID_AUTH_ACTION', statusCode: 400 });
      },
    },
  });
  for (const body of [null, 'bad', 0]) {
    const res = await invoke('/api/auth/accounts/switch', body, { trustedNativeClient: true });
    assert.deepEqual(res, { status: 400, body: { error: 'INVALID_AUTH_ACTION' } });
  }
  assert.deepEqual(seen, [
    { accountKey: undefined, interruptConfirmed: false },
    { accountKey: undefined, interruptConfirmed: false },
    { accountKey: undefined, interruptConfirmed: false },
  ]);
});
