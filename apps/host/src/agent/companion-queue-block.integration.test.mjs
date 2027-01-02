import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { createTaskDigestReader } from '../../../desktop/src/main/mcp-integrations/taskDigest.ts';
import { createHostGroupTaskTool } from './group-task-tool.ts';
import { createHostSessionControl } from './session-control.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { exerciseHostCompanion } from '../../scripts/companion-runtime.integration.mjs';
import { createHostToolService } from './host-tools.ts';
import { createHostConfirmations } from '../host-confirmations.ts';
import { createBotDmThreadToolCallbacks } from '../../../desktop/src/main/localDb/botDmThreadToolCore.ts';
import { createBotPermissionSync } from '../../../desktop/src/main/maker-ipc/botPermissionSyncCore.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { normalizeBotModelRoute } from '../../../desktop/src/shared/botModelChain.ts';
import { markSharedGuestSteer } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.ts';
import { createHostGroupToolAuthority } from './group-execution-local.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';

async function until(check, message) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

test('Host helper creates a private topic and delivers to its returned ID in the same turn', t =>
  exerciseHostCompanion(t, async ({ home, ownerId, canonical, botId, assembly, maker, input, client, enqueue, phone, enqueueMobile, invoke, moveHome }) => {
    const current = () => getCurrentDbClientSnapshot()?.client === client;
    const handoff = createHostSessionHandoff({
      input, agents: () => ['codex'], isSelfDeviceId: id => id === 'node-fixture',
      captureCompanionDelivery: async id => (await assembly.runtime().captureHome(id))?.assertCurrent ?? null,
      assertProviderExecutionSupported() {},
    });
    const groupTasks = createHostGroupTaskTool({
      activeInput: input.activeGroupInput, provenance: input.acceptedInputProvenance,
      isTaskCardOpener: () => false, noteTaskReturn: () => {}, handoff: () => handoff,
      authority: createHostGroupToolAuthority(key => key), deviceId: () => 'node-fixture',
      readSource: id => client.queryOne('SELECT title FROM sessions WHERE id = ?', [id]),
      isActiveInputAccountScoped: input.isActiveInputAccountScoped,
    });
    const anchors = [];
    const row = await client.queryOne('SELECT model, provider_id AS providerId FROM sessions WHERE id = ?', [canonical]);
    const tools = createHostToolService({
      profileDir: home, ownerId, current,
      owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
      deviceId: () => 'node-fixture', getSession: id => maker.getSession(id), getGhost: () => null,
      confirmations: createHostConfirmations({ current }), t: key => key,
      taskActions: { input: input.taskActionInput }, groupTasks,
      botDmThreads: createBotDmThreadToolCallbacks({
        capture(context) {
          const id = context.sessionId;
          const provenance = input.acceptedInputProvenance(id)?.clientId;
          const valid = () => current() && provenance && input.acceptedInputProvenance(id)?.clientId === provenance &&
            input.isActiveInputAccountScoped(id) && maker.getSession(id)?.instanceId === context.sessionInstanceId;
          if (!valid()) return;
          return { assertCurrent: () => assert.ok(valid()), assertOwnerCurrent: () => assert.ok(current()) };
        },
        createPorts: guard => ({
          ...createBotPermissionSync({ getMakerIfReady: () => maker, broadcastSessionPatched() {} }, { guard }),
          userDataDir: ownerScopedUserDataPath(),
          readPrimaryRoute: async () => normalizeBotModelRoute({ harness: 'codex', ...row }),
          onAnchor: message => anchors.push(message),
        }),
      }),
    });
    t.after(() => tools.close());
    await enqueue(canonical, { clientId: 'private-topic-dispatch', text: 'Create a private topic' });
    await until(() => maker.getSession(canonical)?.isTurnRunning(), 'canonical turn did not start');
    const provider = tools.providers.find(p => p.name === 'cindy_helper');
    const helper = id => {
      const mcp = provider.toHostTools({ sessionId: id, sessionInstanceId: maker.getSession(id).instanceId,
        agentKind: 'codex', workingDir: home });
      t.after(() => mcp.close());
      return async (name, args) => JSON.parse((await mcp.call(name, args)).content[0].text);
    };
    const call = helper(canonical);
    const request = { summary: 'Review the build', idempotency_key: 'private-topic' };
    const created = await call('ensure_dm_thread', request);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.created, true);
    const reused = await call('ensure_dm_thread', request);
    assert.equal(reused.ok, true, JSON.stringify(reused));
    assert.equal(reused.thread_session_id, created.thread_session_id);
    assert.equal(reused.created, false);
    assert.equal(anchors.length, 1);
    const list = await call('list_dm_threads', {});
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.equal(list.threads[0].thread_session_id, created.thread_session_id);
    const topic = created.thread_session_id;
    const delivered = await call('send_to_session', { target_session_id: topic, message: 'Check the build' });
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.target_session_id, topic);
    await until(() => maker.getSession(topic)?.sent.length === 1, 'topic execution did not receive the message');
    const live = maker.getSession(topic);
    assert.match(live.sent[0], /Review the build/);
    assert.match(live.sent[0], /Check the build$/);
    const messageCount = async id => (await client.queryOne("SELECT count(*) AS count FROM messages WHERE session_id = ? AND role = 'user'", [id])).count;
    assert.equal(await messageCount(topic), 1);

    const again = await call('send_to_session', { target_session_id: reused.thread_session_id, message: 'Check the tests' });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.target_session_id, topic);
    assert.equal(input.projection(topic).pendingQueue.length, 1);

    const topicCall = helper(topic);
    const sibling = await topicCall('ensure_dm_thread', { root_client_id: 'private-topic-dispatch' });
    assert.equal(sibling.ok, true, JSON.stringify(sibling));
    assert.equal(sibling.created, true);
    const otherTopic = sibling.thread_session_id;
    const fromThread = await topicCall('send_to_session', { target_session_id: otherTopic, message: 'Check the logs' });
    assert.equal(fromThread.ok, true, JSON.stringify(fromThread));
    await until(() => maker.getSession(otherTopic)?.sent.length === 1, 'sibling topic did not receive the message');
    assert.match(maker.getSession(otherTopic).sent[0], /Check the logs$/);

    const otherRoot = randomUUID();
    const foreignBot = 'foreign-fixture-buddy';
    const foreignTopic = randomUUID();
    for (const id of [otherRoot, foreignTopic]) {
      await client.exec(`INSERT INTO sessions (id,source,status,working_dir,agent_kind,model,created_at,updated_at)
        SELECT ?,source,status,working_dir,agent_kind,model,created_at,updated_at FROM sessions WHERE id=?`, [id, canonical]);
    }
    await client.exec('INSERT INTO bot_profiles (id,display_name,canonical_session_id,created_at,updated_at) VALUES (?,?,?,?,?)',
      [foreignBot, 'Foreign fixture buddy', otherRoot, Date.now(), Date.now()]);
    await client.exec("INSERT INTO bot_session_links (id,bot_id,session_id,role,created_at) VALUES (?,?,?,'canonical',?)",
      [randomUUID(), foreignBot, otherRoot, Date.now()]);
    await client.exec(`INSERT INTO messages (id,session_id,client_id,role,content,created_at)
      SELECT ?,?,'foreign-root',role,content,created_at FROM messages WHERE session_id=? AND client_id=?`,
      [randomUUID(), otherRoot, canonical, created.root_client_id]);
    await client.exec("INSERT INTO bot_session_links (id,bot_id,session_id,role,route_key,created_at) VALUES (?,?,?,'thread',?,?)",
      [randomUUID(), foreignBot, foreignTopic, `dm-thread:${otherRoot}:foreign-root`, Date.now()]);

    const snapshot = async () => ({
      messages: await client.query('SELECT id, session_id, client_id, content FROM messages ORDER BY id'),
      sessions: await client.query('SELECT id,status FROM sessions ORDER BY id'),
      links: await client.query('SELECT * FROM bot_session_links ORDER BY id'),
      pending: (await client.query('SELECT session_id AS id FROM bot_session_links ORDER BY session_id')).map(({ id }) => input.projection(id).pendingQueue),
      sent: [...maker.sessions.values()].map(session => [session.id, session.sent.length]),
    });
    const refuse = async (caller, id) => {
      const before = await snapshot();
      const result = await caller('send_to_session', { target_session_id: id, message: 'Must not be delivered' });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.deepEqual(await snapshot(), before);
    };
    await refuse(call, foreignTopic);
    for (const role of ['group', 'channel', 'routine']) {
      await client.exec('UPDATE bot_session_links SET role=? WHERE session_id=?', [role, topic]);
      try { await refuse(topicCall, otherTopic); }
      finally { await client.exec("UPDATE bot_session_links SET role='thread' WHERE session_id=?", [topic]); }
    }
    await client.exec("UPDATE sessions SET source='desktop' WHERE id=?", [topic]);
    try { await refuse(topicCall, otherTopic); }
    finally { await client.exec("UPDATE sessions SET source='bot' WHERE id=?", [topic]); }
    const releaseGuest = markSharedGuestSteer(live);
    try { await refuse(topicCall, otherTopic); }
    finally { releaseGuest(); }
    await client.exec('UPDATE messages SET rewind_at=? WHERE session_id=? AND client_id=?', [Date.now(), canonical, 'private-topic-dispatch']);
    await refuse(call, otherTopic);
    await client.exec('UPDATE messages SET rewind_at=NULL WHERE session_id=? AND client_id=?', [canonical, 'private-topic-dispatch']);

    const failedMeta = JSON.stringify({ failedSamplingAttempt: { threadId: 'thread', turnId: 'turn', attempt: 1, itemId: 'failed' } });
    await client.exec('INSERT INTO messages (id,session_id,client_id,role,content,created_at,agent_meta) VALUES (?,?,?,?,?,?,?)',
      [randomUUID(), canonical, 'failed-anchor', 'assistant', JSON.stringify('Hidden failed answer'), Date.now(), failedMeta]);
    await t.test('rejects an already failed anchor without writing a topic', async () => {
      const before = await snapshot();
      assert.deepEqual(await call('ensure_dm_thread', { root_client_id: 'failed-anchor' }),
        { ok: false, errorCode: 'ROOT_UNAVAILABLE', data: { hint: '原消息已不在私聊里' } });
      assert.deepEqual(await snapshot(), before);
    });
    const followUp = await call('ensure_dm_thread', { summary: 'Phone follow-up', idempotency_key: 'phone-follow-up' });
    assert.equal(followUp.ok, true, JSON.stringify(followUp));
    const phoneTopic = followUp.thread_session_id;
    const profile = () => invoke('local-db:bots:get', [botId], phone);
    await t.test('the real Host profile advertises and identifies a zero-reply private topic', async () => {
      const view = await profile();
      assert.equal(view.dmThreadsSupported, true);
      assert.equal(view.canonicalSessionId, canonical);
      assert.ok((await invoke('local-db:bots:list', [], phone)).some(row => row.id === botId && row.dmThreadsSupported === true));
      assert.ok(view.sessions.some(session => session.id === phoneTopic && session.role === 'thread' && session.status === 'active' &&
        session.threadRoot?.rootSessionId === canonical && session.threadRoot?.rootClientId === followUp.root_client_id));
      const task = await invoke('local-db:sessions:get', [phoneTopic], phone);
      assert.equal(task.id, phoneTopic);
      assert.equal(task.source, 'bot');
      assert.equal(await messageCount(phoneTopic), 0);
      const root = { botId, rootSessionId: canonical };
      const listed = await invoke('local-db:bots:dm-thread:list', [root], phone);
      assert.ok(listed.some(thread => thread.sessionId === phoneTopic && thread.replyCount === 0));
      const opened = await invoke('local-db:bots:dm-thread:ensure', [{ ...root, rootClientId: followUp.root_client_id }], phone);
      assert.deepEqual(opened, { ok: true, sessionId: phoneTopic, created: false });
    });
    await t.test('same-account phone input starts a zero-reply private topic', async () => {
      await enqueue(phoneTopic, { clientId: 'phone-topic-first-reply', text: 'First phone reply' }, phone);
      await until(() => maker.getSession(phoneTopic)?.sent.length === 1, 'phone reply did not start the companion topic');
      assert.match(maker.getSession(phoneTopic).sent[0], /First phone reply$/);
      assert.equal(await messageCount(phoneTopic), 1);
    });
    await client.exec('UPDATE messages SET agent_meta=? WHERE session_id=? AND client_id=?', [failedMeta, canonical, followUp.root_client_id]);
    await t.test('a newly failed anchor invalidates reuse, listing, agent delivery and user input', async () => {
      const before = await snapshot();
      const list = await call('list_dm_threads', {});
      assert.equal(list.ok, true);
      assert.ok(!list.threads.some(thread => thread.thread_session_id === phoneTopic));
      assert.equal((await call('ensure_dm_thread', { root_client_id: followUp.root_client_id })).errorCode, 'ROOT_UNAVAILABLE');
      assert.equal((await call('ensure_dm_thread', { summary: 'Phone follow-up', idempotency_key: 'phone-follow-up' })).errorCode, 'ROOT_UNAVAILABLE');
      assert.ok(!(await profile()).sessions.some(session => session.id === phoneTopic));
      assert.ok(!(await invoke('local-db:bots:dm-thread:list', [{ botId, rootSessionId: canonical }], phone)).some(thread => thread.sessionId === phoneTopic));
      const ensure = rootClientId => invoke('local-db:bots:dm-thread:ensure', [{ botId, rootSessionId: canonical, rootClientId }], phone);
      assert.equal((await ensure('failed-anchor')).errorCode, 'ROOT_UNAVAILABLE');
      assert.equal((await ensure(followUp.root_client_id)).errorCode, 'ROOT_UNAVAILABLE');
      await assert.rejects(invoke('local-db:bots:dm-thread:ensure', [{ botId, rootSessionId: otherRoot, rootClientId: 'foreign-root' }], phone));
      await refuse(call, phoneTopic);
      await assert.rejects(enqueue(phoneTopic, { clientId: 'phone-topic-denied', text: 'Hidden anchor' }, phone));
      assert.deepEqual(await snapshot(), before);
    });
    await t.test('guest input is refused even when a private topic has a visible anchor', async () => {
      const before = await snapshot();
      await runDeviceLinkInvokeContext({ channel: 'maker:input:enqueue', controllerDeviceId: 'shared-task-guest', sharedTask: true },
        () => assert.rejects(enqueueMobile(topic, { clientId: 'guest-topic-input', text: 'Guest reply' }), error => error.code === 'PERMISSION_DENIED'));
      assert.deepEqual(await snapshot(), before);
    });

    const finish = session => session.emit({ type: 'done', data: {},
      sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });
    finish(maker.getSession(canonical));
    finish(live);
    await until(() => live.sent.length === 2, 'queued topic delivery was lost when the sender turn ended');
    assert.match(live.sent[1], /Check the tests$/);
    assert.equal(await messageCount(topic), 2);
    assert.equal(await messageCount(otherTopic), 1);
    assert.equal(await messageCount(foreignTopic), 0);
    await t.test('phone input is refused after the companion home moves', async () => {
      await moveHome('next-device');
      const before = await snapshot();
      await assert.rejects(enqueue(topic, { clientId: 'phone-topic-moved', text: 'Moved home' }, phone));
      assert.deepEqual(await snapshot(), before);
    });
  }, 'codex'));

test('two public deliveries to a Codex companion retain their IDs through a pre-admission refusal', t =>
  exerciseHostCompanion(t, async ({ canonical, botId, assembly, maker, input, client }) => {
    const caller = 'fixture-sender';
    const missing = '11111111-1111-4111-8111-111111111111';
    const row = await client.queryOne('SELECT title, model, agent_kind AS agentKind FROM sessions WHERE id = ?', [canonical]);
    assert.equal(row.agentKind, 'codex');
    const profile = { agentKind: row.agentKind, model: row.model, providerId: null, effort: null, fastMode: false };
    const control = createHostSessionControl({
      input, getMaker: () => maker, getLiveActivity: () => null, isSelfDeviceId: () => true,
      getKnownDeviceName: () => null, readProviderGroupBinding: () => null,
      runtime: {
        readSessionRuntimeProfiles: async () => ({ baseline: profile, effective: profile,
          control: { generation: 0, lastRouteChange: null }, pendingMutation: null }),
        readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      },
    });
    const handoff = createHostSessionHandoff({
      input, agents: () => ['codex'], isSelfDeviceId: () => true,
      captureCompanionDelivery: async id => id === botId && assembly.runtime().canRun(id)
        ? () => assert.ok(assembly.runtime().canRun(id)) : null,
      assertProviderExecutionSupported() {},
    });
    const sendToSession = createHostGroupTaskTool({
      activeInput: () => undefined, provenance: () => undefined, handoff: () => handoff,
      isTaskCardOpener: (sender, target) => sender === caller && (target === canonical || target === missing),
      noteTaskReturn: () => {},
      deviceId: () => 'fixture-host', readSource: async () => ({ title: 'Fixture sender' }),
    });
    const taskDigest = createTaskDigestReader({
      now: Date.now, watched: () => null,
      local: {
        readSession: async id => id === canonical ? { title: row.title, status: 'active', route: null } : null,
        readActivity: async id => (await control.getSessionRuntime({ targetSessionId: id })).runtime,
        queuedCount: async id => (await control.listSessionQueue(id)).messages.length,
        readLastExchange: async () => ({}), prStatus: async () => null,
      },
    });
    const server = createXdtHelperMcpServer({ sendToSession, sessionControl: control, sessionQueue: control,
      history: { taskDigest, resolveSessionScope: async () => ({ ok: true, sessionIds: [canonical] }) },
    }, { agentKind: 'codex', sessionId: caller, workingDir: '.' });
    t.after(() => server.close());
    const call = async (name, args) => {
      const response = await server.hostTools.call(name, args);
      const result = JSON.parse(response.content[0].text);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };
    const absent = await server.hostTools.call('send_to_session', { target_session_id: missing, message: 'Check missing task' });
    assert.equal(absent.isError, true);
    assert.deepEqual(JSON.parse(absent.content[0].text), {
      ok: false, errorCode: 'NOT_FOUND', data: {
        hint: 'Session does not exist\nBare task IDs and local:: IDs are resolved by the Cindy host handling this call. The message was not sent.',
      },
    });
    const coordinator = input.orcaCoordinator();
    const ids = [];
    coordinator.setExecutionPaused(canonical, true);
    for (const message of ['Check delivery A', 'Check delivery B']) {
      const receipt = await call('send_to_session', { target_session_id: canonical, message,
        ...(ids.length ? { delivery: 'steer' } : {}) });
      assert.equal(receipt.target_session_id, canonical);
      const queued = (await control.listSessionQueue(canonical)).messages.find(entry => entry.content === message);
      assert.ok(queued, JSON.stringify(receipt));
      if (ids.length) {
        assert.equal(receipt.queued_message_id, queued.queuedMessageId);
        assert.equal(receipt.wake_kind, 'queued');
        assert.equal(receipt.steer_fallback_reason, 'INPUT_BOUNDARY_BUSY');
      }
      ids.push(queued.queuedMessageId);
    }
    assert.notEqual(ids[0], ids[1]);
    const list = () => call('list_session_queue', { session_id: canonical });
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    const originalGate = coordinator.deps.hasPendingCredentialSwitch;
    coordinator.deps.hasPendingCredentialSwitch = () => true;
    await input.resume(canonical);
    assert.equal((await list()).queue_stall, undefined);
    clock.mock.mockImplementation(() => now + 61000);
    assert.deepEqual((await list()).queue_stall, {
      queued_message_id: ids[0], reason: 'dispatch_blocked', next_action: 'resume',
    });
    await client.exec('UPDATE sessions SET hidden_at=? WHERE id=?', [now, canonical]);
    assert.equal((await list()).queue_stall, undefined);
    await client.exec('UPDATE sessions SET hidden_at=NULL WHERE id=?', [canonical]);
    coordinator.setExecutionPaused(canonical, true);
    assert.equal((await list()).queue_stall, undefined);
    clock.mock.restore();
    coordinator.deps.hasPendingCredentialSwitch = originalGate;
    const createSession = maker.createSession.bind(maker);
    t.mock.method(maker, 'createSession', async opts => {
      const live = await createSession(opts);
      live.getTurnControlSnapshot = () => ({ turnGeneration: live.generation, gracefulStopState: 'none' });
      t.mock.method(live, 'send', () => { throw new Error('[NOT_FOUND] Session does not exist'); }, { times: 1 });
      return live;
    }, { times: 1 });
    await input.resume(canonical);
    await until(() => input.projection(canonical).recovery?.clientId === ids[0], 'first input was not retained');
    const statuses = () => Promise.all(['get_session_runtime', 'get_task_digest'].map(name => call(name, { session_id: canonical })));
    for (const status of await statuses()) assert.deepEqual(status.queue_block,
      { code: 'NOT_FOUND', queuedMessageId: ids[0], nextAction: 'list_session_queue' });
    const queue = () => input.projection(canonical).pendingQueue.map(item => item.clientId);
    assert.deepEqual(queue(), ids);
    const recorded = () => client.query('SELECT client_id AS id FROM messages WHERE session_id = ? AND role = ? ORDER BY rowid',
      [canonical, 'user']);
    assert.deepEqual((await recorded()).filter(item => ids.includes(item.id)), []);
    await input.retryLastError(canonical, { ownerConfirmed: true, confirmedRecoveryClientId: ids[0] });
    for (let turn = 0; turn < ids.length; turn++) {
      await until(() => maker.getSession(canonical)?.isTurnRunning(), 'retry did not start');
      const session = maker.getSession(canonical);
      const accepted = (await recorded()).map(item => item.id).filter(id => ids.includes(id));
      session.emit({ type: 'done', source: 'codex', data: {}, sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });
      if (accepted.length === ids.length) break;
    }
    await until(() => !input.isTurnRunning(canonical), 'last input is still active');
    assert.deepEqual((await recorded()).map(item => item.id).filter(id => ids.includes(id)), ids);
    assert.deepEqual(maker.getSession(canonical).sent.join(' ').match(/Check delivery [AB]/g), ['Check delivery A', 'Check delivery B']);
    assert.deepEqual(queue(), []);
    for (const status of await statuses()) assert.equal(status.queue_block, undefined);
  }, 'codex'));
